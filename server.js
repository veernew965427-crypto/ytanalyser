require('dotenv').config();
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const fetch = require('node-fetch');
const { GoogleAIFileManager } = require("@google/generative-ai/server");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const videoStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + Math.round(Math.random() * 1e9) + path.extname(file.originalname))
});
const uploadVideo = multer({ storage: videoStorage, limits: { fileSize: 100 * 1024 * 1024 } });

const imageStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, 'thumb-' + Date.now() + path.extname(file.originalname))
});
const uploadImage = multer({ storage: imageStorage, limits: { fileSize: 10 * 1024 * 1024 } });

// In-memory job tracking (stores full result for chat context)
const jobs = {};
let youtubeAuthState = null;
let youtubeTokenStore = null;
let youtubeChannelCache = null;

function generateJobId() {
    return Date.now().toString(36) + Math.random().toString(36).substring(2, 7);
}

function isConfigured(value, placeholderHints = []) {
    if (!value || !String(value).trim()) return false;
    const normalized = String(value).toLowerCase();
    return !['your_', 'paste_', 'add_', 'replace_', 'client_id_here', 'client_secret_here', ...placeholderHints]
        .some(hint => normalized.includes(hint));
}

const getApiKeys = () => [
    process.env.GEMINI_API_KEY_1,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.GEMINI_API_KEY_5,
    process.env.GEMINI_API_KEY_6,
    process.env.GEMINI_API_KEY
].filter(key => isConfigured(key, ['gemini_api_key_here']));

const getGroqApiKey = () => isConfigured(process.env.GROQ_API_KEY, ['groq_api_key_here']) ? process.env.GROQ_API_KEY.trim() : null;
const getGroqModel = () => process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

function getYoutubeConfig() {
    return {
        clientId: isConfigured(process.env.GOOGLE_CLIENT_ID, ['google_client_id_here']) ? process.env.GOOGLE_CLIENT_ID.trim() : null,
        clientSecret: isConfigured(process.env.GOOGLE_CLIENT_SECRET, ['google_client_secret_here']) ? process.env.GOOGLE_CLIENT_SECRET.trim() : null,
        redirectUri: process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/api/youtube/oauth2callback`
    };
}

function isYoutubeConfigured() {
    const cfg = getYoutubeConfig();
    return Boolean(cfg.clientId && cfg.clientSecret);
}

function normalizeChatHistory(history = []) {
    return history
        .map(msg => ({
            role: msg.role === 'model' ? 'assistant' : msg.role,
            content: String(msg.content || '').slice(0, 2500)
        }))
        .filter(msg => ['user', 'assistant', 'system'].includes(msg.role) && msg.content);
}

async function runGroqChat(systemPrompt, message, history = []) {
    const apiKey = getGroqApiKey();
    if (!apiKey) throw new Error('No Groq API key configured. Add GROQ_API_KEY in .env and restart.');

    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            model: getGroqModel(),
            messages: [
                { role: 'system', content: systemPrompt },
                ...normalizeChatHistory(history),
                { role: 'user', content: String(message).slice(0, 3000) }
            ],
            temperature: 0.35,
            max_tokens: 900
        })
    });

    const text = await response.text();
    let json = {};
    try { json = JSON.parse(text); } catch { }
    if (!response.ok) {
        throw new Error(json.error?.message || text || 'Groq request failed.');
    }

    return json.choices?.[0]?.message?.content?.trim() || 'I could not generate a response.';
}

async function fetchJson(url, options = {}) {
    const response = await fetch(url, options);
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { }
    if (!response.ok) {
        throw new Error(data.error_description || data.error?.message || text || `Request failed with ${response.status}`);
    }
    return data;
}

function parseIsoDuration(isoDuration = '') {
    const match = isoDuration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!match) return 0;
    const h = Number(match[1] || 0);
    const m = Number(match[2] || 0);
    const s = Number(match[3] || 0);
    return (h * 3600) + (m * 60) + s;
}

function formatDuration(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatApiDate(date) {
    return date.toISOString().slice(0, 10);
}

function daysAgo(days) {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - days);
    return date;
}

function getThumbnailDimensions(videoAspect, videoWidth, videoHeight) {
    const ratio = videoWidth && videoHeight ? videoWidth / videoHeight : null;
    const aspect = ratio ? (ratio < 0.85 ? '9:16' : ratio > 1.2 ? '16:9' : '1:1') : videoAspect;
    if (aspect === '9:16') return { width: 1080, height: 1920, aspect };
    if (aspect === '1:1') return { width: 1080, height: 1080, aspect };
    return { width: 1280, height: 720, aspect: '16:9' };
}

function buildThumbnailPrompt(basePrompt, aspect) {
    const formatText = aspect === '9:16'
        ? 'vertical 9:16 YouTube Shorts cover'
        : aspect === '1:1'
            ? 'square social video cover'
            : 'wide 16:9 YouTube thumbnail';
    return [
        basePrompt,
        `Create a ${formatText}.`,
        'Make it sharp, high contrast, clean, clickable, and not stretched.',
        'Keep faces and text natural, centered, readable, and inside safe margins.',
        'No warped bodies, no broken letters, no clutter, no watermark.'
    ].join(' ');
}

async function generateHuggingFaceThumbnail(prompt, jobId, aspect, width, height, logs = []) {
    const apiKey = process.env.HF_API_KEY;
    if (!apiKey) {
        logs.push(`⚠️ Hugging Face API key (HF_API_KEY) is missing in environment variables. Falling back to Pollinations...`);
        return null;
    }
    const models = [
        'black-forest-labs/FLUX.1-schnell',
        'stabilityai/stable-diffusion-xl-base-1.0'
    ];

    const generatedThumbsDir = path.join(__dirname, 'public', 'generated-thumbs');
    if (!fs.existsSync(generatedThumbsDir)) {
        fs.mkdirSync(generatedThumbsDir, { recursive: true });
    }
    const filename = `thumb-${jobId || Date.now()}-${Math.round(Math.random() * 1000)}.png`;
    const filepath = path.join(generatedThumbsDir, filename);

    logs.push(`🎨 Requesting thumbnail from Hugging Face API...`);

    const aspectDescription = aspect === '9:16' 
        ? 'vertical 9:16 aspect ratio YouTube Shorts cover' 
        : aspect === '1:1' 
            ? 'square 1:1 social video cover' 
            : 'widescreen 16:9 YouTube thumbnail';
            
    const optimizedPrompt = `${prompt}, YouTube thumbnail style, high contrast, clean composition, vibrant color grade, highly clickable, ultra-detailed 4k, professional, 3d render style, ${aspectDescription}`;

    for (const model of models) {
        try {
            logs.push(`🎨 Trying Hugging Face model: ${model}`);
            const response = await fetch(`https://api-inference.huggingface.co/models/${model}`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    inputs: optimizedPrompt,
                    parameters: {
                        width: aspect === '9:16' ? 576 : (aspect === '1:1' ? 768 : 1024),
                        height: aspect === '9:16' ? 1024 : (aspect === '1:1' ? 768 : 576)
                    }
                }),
                timeout: 35000
            });

            if (response.ok) {
                const contentType = response.headers.get('content-type') || '';
                if (contentType.includes('application/json')) {
                    const jsonRes = await response.json();
                    if (jsonRes.estimated_time) {
                        logs.push(`⏳ HF model is loading, estimated time: ${Math.round(jsonRes.estimated_time)}s. Retrying...`);
                        continue;
                    }
                    logs.push(`⚠️ HF API returned json: ${JSON.stringify(jsonRes)}`);
                    continue;
                }
                
                const arrayBuffer = await response.arrayBuffer();
                const buffer = Buffer.from(arrayBuffer);
                if (buffer.length > 5000) {
                    fs.writeFileSync(filepath, buffer);
                    logs.push(`✨ Thumbnail generated successfully using Hugging Face (${model})!`);
                    return `/generated-thumbs/${filename}`;
                } else {
                    logs.push(`⚠️ Received empty/invalid image buffer from HF.`);
                }
            } else {
                const errText = await response.text();
                logs.push(`⚠️ HF model ${model} failed: ${response.status} - ${errText.substring(0, 100)}`);
            }
        } catch (err) {
            logs.push(`⚠️ Error with HF model ${model}: ${err.message}`);
        }
    }

    logs.push(`⚠️ Hugging Face API failed or timed out. Falling back to Pollinations AI...`);
    try {
        const fallbackUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(optimizedPrompt)}?width=${width}&height=${height}&nologo=true&enhance=true&safe=true&seed=${Math.floor(Math.random() * 100000)}`;
        const imageRes = await fetch(fallbackUrl);
        if (imageRes.ok) {
            const arrayBuffer = await imageRes.arrayBuffer();
            fs.writeFileSync(filepath, Buffer.from(arrayBuffer));
            logs.push(`✅ Fallback thumbnail generated successfully via Pollinations AI.`);
            return `/generated-thumbs/${filename}`;
        }
    } catch (fallbackErr) {
        logs.push(`❌ Fallback Pollinations AI also failed: ${fallbackErr.message}`);
    }

    return null;
}

function escapeHtml(value = '') {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

async function getYoutubeAccessToken() {
    if (!youtubeTokenStore) throw new Error('YouTube account is not linked yet.');
    const cfg = getYoutubeConfig();
    const expiresAt = youtubeTokenStore.expires_at || 0;
    if (expiresAt && Date.now() < expiresAt - 60000) return youtubeTokenStore.access_token;
    if (!youtubeTokenStore.refresh_token) throw new Error('YouTube session expired. Please link your account again.');

    const tokenData = await fetchJson('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            refresh_token: youtubeTokenStore.refresh_token,
            grant_type: 'refresh_token'
        }).toString()
    });

    youtubeTokenStore = {
        ...youtubeTokenStore,
        ...tokenData,
        refresh_token: tokenData.refresh_token || youtubeTokenStore.refresh_token,
        expires_at: Date.now() + ((tokenData.expires_in || 3600) * 1000)
    };
    return youtubeTokenStore.access_token;
}

async function youtubeFetch(endpoint, query) {
    const accessToken = await getYoutubeAccessToken();
    const params = new URLSearchParams(query);
    return fetchJson(`https://www.googleapis.com/youtube/v3/${endpoint}?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
    });
}

async function youtubeAnalyticsFetch(query) {
    const accessToken = await getYoutubeAccessToken();
    const params = new URLSearchParams(query);
    return fetchJson(`https://youtubeanalytics.googleapis.com/v2/reports?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
    });
}

function rowsToObjects(report) {
    const headers = report.columnHeaders || [];
    return (report.rows || []).map(row => {
        const item = {};
        headers.forEach((header, index) => {
            item[header.name] = row[index];
        });
        return item;
    });
}

async function tryAnalyticsReport(query) {
    try {
        const report = await youtubeAnalyticsFetch(query);
        return { ok: true, rows: rowsToObjects(report), raw: report };
    } catch (err) {
        return { ok: false, error: err.message, rows: [] };
    }
}

async function loadYoutubeAnalyticsSnapshot() {
    const startDate = formatApiDate(daysAgo(28));
    const endDate = formatApiDate(daysAgo(1));
    const base = { ids: 'channel==MINE', startDate, endDate };

    const overview = await tryAnalyticsReport({
        ...base,
        metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares'
    });
    const daily = await tryAnalyticsReport({
        ...base,
        dimensions: 'day',
        metrics: 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,likes,comments',
        sort: 'day'
    });
    const topVideos = await tryAnalyticsReport({
        ...base,
        dimensions: 'video',
        metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,comments,shares',
        sort: '-views',
        maxResults: '25'
    });
    const trafficSources = await tryAnalyticsReport({
        ...base,
        dimensions: 'insightTrafficSourceType',
        metrics: 'views,estimatedMinutesWatched',
        sort: '-views',
        maxResults: '12'
    });
    const countries = await tryAnalyticsReport({
        ...base,
        dimensions: 'country',
        metrics: 'views,estimatedMinutesWatched,averageViewDuration',
        sort: '-views',
        maxResults: '12'
    });

    const anyOk = [overview, daily, topVideos, trafficSources, countries].some(report => report.ok);
    return {
        available: anyOk,
        range: { startDate, endDate, label: 'Last 28 days' },
        overview: overview.rows[0] || null,
        daily: daily.rows,
        topVideos: topVideos.rows,
        trafficSources: trafficSources.rows,
        countries: countries.rows,
        errors: [overview, daily, topVideos, trafficSources, countries]
            .filter(report => !report.ok)
            .map(report => report.error)
            .filter(Boolean)
            .slice(0, 3)
    };
}

async function loadYoutubeChannelData(forceRefresh = false) {
    if (youtubeChannelCache && !forceRefresh) return youtubeChannelCache;

    const channelResponse = await youtubeFetch('channels', {
        part: 'snippet,statistics,contentDetails,brandingSettings',
        mine: 'true'
    });
    const channel = channelResponse.items?.[0];
    if (!channel) throw new Error('No YouTube channel found for this account.');

    const uploadsPlaylistId = channel.contentDetails?.relatedPlaylists?.uploads;
    const videoLimitSetting = String(process.env.YOUTUBE_VIDEO_FETCH_LIMIT || '100').toLowerCase();
    const videoLimit = videoLimitSetting === 'all' ? Infinity : Math.max(1, Number(videoLimitSetting) || 100);
    const playlistItems = [];
    let pageToken = null;

    do {
        const page = await youtubeFetch('playlistItems', {
            part: 'snippet,contentDetails',
            playlistId: uploadsPlaylistId,
            maxResults: '50',
            ...(pageToken ? { pageToken } : {})
        });
        playlistItems.push(...(page.items || []));
        pageToken = page.nextPageToken;
    } while (pageToken && playlistItems.length < videoLimit);

    const selectedItems = playlistItems.slice(0, Number.isFinite(videoLimit) ? videoLimit : playlistItems.length);
    const ids = selectedItems.map(item => item.contentDetails?.videoId).filter(Boolean);
    const details = [];
    for (let i = 0; i < ids.length; i += 50) {
        const chunk = ids.slice(i, i + 50);
        const page = await youtubeFetch('videos', {
            part: 'snippet,statistics,contentDetails,status',
            id: chunk.join(',')
        });
        details.push(...(page.items || []));
    }

    const videos = details.map(video => {
        const durationSeconds = parseIsoDuration(video.contentDetails?.duration);
        const stats = video.statistics || {};
        const snippet = video.snippet || {};
        const isShort = durationSeconds > 0 && durationSeconds <= 60;
        return {
            id: video.id,
            title: snippet.title,
            description: (snippet.description || '').slice(0, 700),
            publishedAt: snippet.publishedAt,
            thumbnail: snippet.thumbnails?.maxres?.url || snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url || '',
            url: `https://www.youtube.com/watch?v=${video.id}`,
            type: isShort ? 'Short' : 'Video',
            duration: formatDuration(durationSeconds),
            durationSeconds,
            viewCount: Number(stats.viewCount || 0),
            likeCount: Number(stats.likeCount || 0),
            commentCount: Number(stats.commentCount || 0),
            tags: snippet.tags || [],
            privacyStatus: video.status?.privacyStatus || 'unknown',
            uploadStatus: video.status?.uploadStatus || 'unknown'
        };
    }).sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));

    const totalViews = videos.reduce((sum, video) => sum + video.viewCount, 0);
    const totalLikes = videos.reduce((sum, video) => sum + video.likeCount, 0);
    const totalComments = videos.reduce((sum, video) => sum + video.commentCount, 0);
    const shorts = videos.filter(video => video.type === 'Short');
    const longVideos = videos.filter(video => video.type === 'Video');
    const avg = list => list.length ? Math.round(list.reduce((sum, video) => sum + video.viewCount, 0) / list.length) : 0;
    const sortedByViews = [...videos].sort((a, b) => b.viewCount - a.viewCount);
    const dates = videos.map(video => new Date(video.publishedAt)).filter(date => !Number.isNaN(date.getTime()));
    const gaps = [];
    for (let i = 0; i < dates.length - 1; i++) {
        gaps.push(Math.abs(dates[i] - dates[i + 1]) / (1000 * 60 * 60 * 24));
    }
    const avgGapDays = gaps.length ? Math.round(gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length) : null;

    const channelStats = channel.statistics || {};
    const summary = {
        totalVideosFetched: videos.length,
        shortsCount: shorts.length,
        videosCount: longVideos.length,
        totalViews,
        averageViews: videos.length ? Math.round(totalViews / videos.length) : 0,
        averageShortViews: avg(shorts),
        averageVideoViews: avg(longVideos),
        totalLikes,
        totalComments,
        engagementRate: totalViews ? Number((((totalLikes + totalComments) / totalViews) * 100).toFixed(2)) : 0,
        bestFormat: avg(shorts) > avg(longVideos) ? 'Shorts are pulling stronger views right now.' : 'Long videos are pulling stronger views right now.',
        uploadCadence: avgGapDays ? `About every ${avgGapDays} day${avgGapDays === 1 ? '' : 's'}` : 'Not enough uploads to calculate.',
        latestUpload: videos[0] || null,
        topVideos: sortedByViews.slice(0, 5),
        recentVideos: videos.slice(0, 12)
    };

    const benchmarkViews = summary.averageViews || 1;
    const enrichedVideos = videos.map(video => {
        const engagementRate = video.viewCount ? Number((((video.likeCount + video.commentCount) / video.viewCount) * 100).toFixed(2)) : 0;
        const ageDays = Math.max(1, Math.round((Date.now() - new Date(video.publishedAt).getTime()) / (1000 * 60 * 60 * 24)));
        const viewsPerDay = Math.round(video.viewCount / ageDays);
        const velocityScore = Math.min(100, Math.round((viewsPerDay / Math.max(1, summary.averageViews / 30)) * 50));
        const performanceScore = Math.min(100, Math.round(
            (Math.min(2, video.viewCount / benchmarkViews) * 42) +
            (Math.min(2, engagementRate / Math.max(1, summary.engagementRate || 1)) * 24) +
            (Math.min(1.5, viewsPerDay / Math.max(1, summary.averageViews / 30)) * 22) +
            (video.type === (summary.averageShortViews > summary.averageVideoViews ? 'Short' : 'Video') ? 12 : 6)
        ));
        return {
            ...video,
            engagementRate,
            ageDays,
            viewsPerDay,
            velocityScore,
            performanceScore,
            studioVerdict: performanceScore >= 78 ? 'Outperforming' : performanceScore >= 55 ? 'Healthy' : 'Needs work'
        };
    });

    const topMomentum = [...enrichedVideos].sort((a, b) => b.viewsPerDay - a.viewsPerDay).slice(0, 5);
    const underperformers = [...enrichedVideos]
        .filter(video => video.viewCount < summary.averageViews && video.ageDays > 3)
        .sort((a, b) => a.performanceScore - b.performanceScore)
        .slice(0, 6);
    const contentMix = {
        shortsShare: videos.length ? Number(((shorts.length / videos.length) * 100).toFixed(1)) : 0,
        videoShare: videos.length ? Number(((longVideos.length / videos.length) * 100).toFixed(1)) : 0,
        recommended: summary.averageShortViews > summary.averageVideoViews
            ? 'Shorts are your faster discovery engine. Use them to test ideas, then turn winners into long videos.'
            : 'Long videos are stronger right now. Use Shorts as teasers and traffic feeders.'
    };

    let analytics = await loadYoutubeAnalyticsSnapshot();
    if (analytics.available && analytics.topVideos.length) {
        const videoLookup = Object.fromEntries(enrichedVideos.map(video => [video.id, video]));
        analytics.topVideos = analytics.topVideos.map(row => ({
            ...row,
            title: videoLookup[row.video]?.title || row.video,
            thumbnail: videoLookup[row.video]?.thumbnail || '',
            url: videoLookup[row.video]?.url || `https://www.youtube.com/watch?v=${row.video}`
        }));
    }

    youtubeChannelCache = {
        linked: true,
        refreshedAt: new Date().toISOString(),
        fetchLimit: videoLimitSetting,
        channel: {
            id: channel.id,
            title: channel.snippet?.title || 'YouTube Channel',
            description: channel.snippet?.description || '',
            customUrl: channel.snippet?.customUrl || '',
            country: channel.snippet?.country || '',
            publishedAt: channel.snippet?.publishedAt || '',
            thumbnail: channel.snippet?.thumbnails?.high?.url || channel.snippet?.thumbnails?.default?.url || '',
            banner: channel.brandingSettings?.image?.bannerExternalUrl || ''
        },
        statistics: {
            viewCount: Number(channelStats.viewCount || 0),
            subscriberCount: channelStats.hiddenSubscriberCount ? null : Number(channelStats.subscriberCount || 0),
            hiddenSubscriberCount: Boolean(channelStats.hiddenSubscriberCount),
            videoCount: Number(channelStats.videoCount || videos.length)
        },
        summary,
        studio: {
            healthScore: Math.min(100, Math.round(
                (summary.engagementRate * 8) +
                (Math.min(100, summary.averageViews / Math.max(1, Number(channelStats.subscriberCount || 1)) * 1000) * 0.25) +
                (contentMix.shortsShare > 20 && contentMix.videoShare > 20 ? 18 : 10) +
                (avgGapDays && avgGapDays <= 7 ? 22 : 12) +
                (topMomentum.length ? 18 : 8)
            )),
            topMomentum,
            underperformers,
            contentMix,
            recommendations: [
                contentMix.recommended,
                avgGapDays && avgGapDays > 7 ? 'Upload gap is high. Keep a fixed weekly rhythm.' : 'Upload rhythm is usable. Keep it predictable.',
                underperformers.length ? 'Repackage weak videos with sharper titles, thumbnails, and pinned comments.' : 'No major weak uploads found in fetched data.',
                topMomentum[0] ? `Double down on topic style: ${topMomentum[0].title}` : 'Upload more content to identify momentum patterns.'
            ]
        },
        analytics,
        videos: enrichedVideos
    };

    return youtubeChannelCache;
}

// ── Download Thumbnail Proxy ──────────────────────────────────────────────────
app.get('/api/download-thumbnail', async (req, res) => {
    const imageUrl = req.query.url;
    if (!imageUrl) return res.status(400).send('Missing URL.');
    try {
        const imageRes = await fetch(imageUrl);
        if (!imageRes.ok) throw new Error('Failed to fetch image.');
        res.setHeader('Content-Disposition', 'attachment; filename="youtube_thumbnail.jpg"');
        res.setHeader('Content-Type', 'image/jpeg');
        res.send(Buffer.from(await imageRes.arrayBuffer()));
    } catch (err) {
        res.status(500).send('Error downloading image.');
    }
});

// ── API Status ────────────────────────────────────────────────────────────────
app.get('/api/status', (req, res) => {
    const keys = getApiKeys();
    res.json({
        status: 'running',
        geminiApiKeyConfigured: keys.length > 0,
        keysCount: keys.length,
        groqConfigured: Boolean(getGroqApiKey()),
        youtubeConfigured: isYoutubeConfigured(),
        youtubeLinked: Boolean(youtubeTokenStore)
    });
});

// ── Video Analysis ────────────────────────────────────────────────────────────
app.post('/api/analyze', uploadVideo.single('video'), async (req, res) => {
    const keys = getApiKeys();
    if (keys.length === 0) {
        if (req.file) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: 'No Gemini API Keys configured.' });
    }
    if (!req.file) return res.status(400).json({ error: 'Please upload a video file.' });

    const jobId = generateJobId();
    jobs[jobId] = { id: jobId, status: 'uploading', progress: 10, logs: ['processing ⚡', '✅ Video uploaded successfully'], result: null, error: null };

    const videoAspect = req.body.videoAspect || '16:9';
    const videoWidth = Number(req.body.videoWidth || 0);
    const videoHeight = Number(req.body.videoHeight || 0);
    res.json({ success: true, jobId });
    runAnalysisWorker(jobId, req.file.path, req.file.mimetype, req.file.originalname, videoAspect, videoWidth, videoHeight);
});

// ── Job Status ────────────────────────────────────────────────────────────────
app.get('/api/job/:jobId', (req, res) => {
    const job = jobs[req.query.jobId || req.params.jobId];
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    res.json(job);
});

// ── Chat With Your Video ──────────────────────────────────────────────────────
app.post('/api/chat', async (req, res) => {
    const { jobId, message, history } = req.body;
    if (!message) return res.status(400).json({ error: 'No message provided.' });

    const job = jobs[jobId];
    const analysisContext = job && job.result ? JSON.stringify(job.result) : null;

    const systemPrompt = `You are an expert YouTube content advisor and AI video coach with deep knowledge of the YouTube algorithm, content creation, SEO, and audience psychology. 
${analysisContext ? `You have already performed a full AI analysis on the user's video. Here is the complete analysis data in JSON format:\n\n${analysisContext.substring(0, 8000)}\n\n` : ''}
Based on this analysis and your expertise, answer the user's question.

CRITICAL RESPONSE RULES:
1. Reply in short bullet points only.
2. Keep each bullet 1 to 2 lines.
3. Give deep, useful guidance, but do not write long paragraphs.
4. Use simple Hinglish or English matching the user's language.
5. Use timestamps and exact analysis data whenever helpful.
6. If you mention YouTube's algorithm, explain it as a practical simulation based on public signals, not private internal data.`;

    try {
        const reply = await runGroqChat(systemPrompt, message, history || []);
        res.json({ reply, provider: 'groq', model: getGroqModel() });
    } catch (err) {
        console.error('Chat error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ── YouTube Account Linking ──────────────────────────────────────────────────
app.get('/api/youtube/auth-url', (req, res) => {
    if (!isYoutubeConfigured()) {
        return res.status(400).json({ error: 'Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI in .env, then restart.' });
    }

    const cfg = getYoutubeConfig();
    youtubeAuthState = crypto.randomBytes(18).toString('hex');
    const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: cfg.redirectUri,
        response_type: 'code',
        scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly',
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state: youtubeAuthState
    });

    res.json({ authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` });
});

app.get('/api/youtube/oauth2callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) {
        return res.send(`<html><body><h3>YouTube linking failed</h3><p>${escapeHtml(error)}</p></body></html>`);
    }
    if (!code || !state || state !== youtubeAuthState) {
        return res.status(400).send('<html><body><h3>Invalid YouTube login request.</h3></body></html>');
    }

    try {
        const cfg = getYoutubeConfig();
        const tokenData = await fetchJson('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code,
                client_id: cfg.clientId,
                client_secret: cfg.clientSecret,
                redirect_uri: cfg.redirectUri,
                grant_type: 'authorization_code'
            }).toString()
        });

        youtubeTokenStore = {
            ...tokenData,
            expires_at: Date.now() + ((tokenData.expires_in || 3600) * 1000)
        };
        youtubeChannelCache = null;
        youtubeAuthState = null;

        res.send(`<!doctype html>
<html>
<head><title>YouTube Linked</title></head>
<body style="font-family:Arial,sans-serif;background:#0f1115;color:#fff;display:grid;place-items:center;min-height:100vh;">
    <div style="text-align:center;">
        <h2>YouTube account linked successfully.</h2>
        <p>You can close this window.</p>
    </div>
    <script>
        if (window.opener) window.opener.postMessage({ type: 'youtube-linked' }, window.location.origin);
        setTimeout(() => window.close(), 700);
    </script>
</body>
</html>`);
    } catch (err) {
        res.status(500).send(`<html><body><h3>YouTube linking failed</h3><p>${escapeHtml(err.message)}</p></body></html>`);
    }
});

app.get('/api/youtube/channel', async (req, res) => {
    if (!youtubeTokenStore) {
        return res.status(401).json({ error: 'YouTube account is not linked yet.' });
    }
    try {
        const data = await loadYoutubeChannelData(req.query.refresh === '1');
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/youtube/disconnect', (req, res) => {
    youtubeTokenStore = null;
    youtubeChannelCache = null;
    youtubeAuthState = null;
    res.json({ success: true });
});

app.post('/api/channel-chat', async (req, res) => {
    const { message, history } = req.body;
    if (!message) return res.status(400).json({ error: 'No message provided.' });
    if (!youtubeTokenStore) return res.status(401).json({ error: 'YouTube account is not linked yet.' });

    try {
        const channelData = await loadYoutubeChannelData(false);
        const compactContext = JSON.stringify({
            channel: channelData.channel,
            statistics: channelData.statistics,
            summary: channelData.summary,
            studio: channelData.studio,
            analytics: {
                available: channelData.analytics?.available,
                range: channelData.analytics?.range,
                overview: channelData.analytics?.overview,
                trafficSources: channelData.analytics?.trafficSources?.slice(0, 8),
                countries: channelData.analytics?.countries?.slice(0, 8)
            },
            videos: channelData.videos.slice(0, 30).map(video => ({
                title: video.title,
                type: video.type,
                views: video.viewCount,
                likes: video.likeCount,
                comments: video.commentCount,
                engagementRate: video.engagementRate,
                performanceScore: video.performanceScore,
                viewsPerDay: video.viewsPerDay,
                duration: video.duration,
                publishedAt: video.publishedAt,
                url: video.url
            }))
        });

        const systemPrompt = `You are a practical YouTube channel growth coach. The user linked their real YouTube account and this is the channel data:\n\n${compactContext.substring(0, 12000)}\n\nResponse rules: use short bullet points, simple Hinglish/English, give direct actions, compare videos using real stats, and avoid long paragraphs. If data is missing, say exactly what is missing.`;
        const reply = await runGroqChat(systemPrompt, message, history || []);
        res.json({ reply, provider: 'groq', model: getGroqModel() });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Standalone Thumbnail Analyzer ─────────────────────────────────────────────
app.post('/api/analyze-thumbnail', uploadImage.single('thumbnail'), async (req, res) => {
    const keys = getApiKeys();
    if (keys.length === 0) { if (req.file) fs.unlinkSync(req.file.path); return res.status(400).json({ error: 'No API keys.' }); }
    if (!req.file) return res.status(400).json({ error: 'No image uploaded.' });

    const localPath = req.file.path;
    try {
        const fileManager = new GoogleAIFileManager(keys[0]);
        const genAI = new GoogleGenerativeAI(keys[0]);

        const uploadResult = await fileManager.uploadFile(localPath, { mimeType: req.file.mimetype, displayName: req.file.originalname });
        let fileState = await fileManager.getFile(uploadResult.file.name);
        let attempts = 0;
        while (fileState.state === "PROCESSING" && attempts < 20) {
            await new Promise(r => setTimeout(r, 2000));
            fileState = await fileManager.getFile(uploadResult.file.name);
            attempts++;
        }
        if (fileState.state !== "ACTIVE") throw new Error('Thumbnail processing failed.');

        const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
        const result = await model.generateContent({
            contents: [{ role: 'user', parts: [{ fileData: { fileUri: uploadResult.file.uri, mimeType: uploadResult.file.mimeType } }, { text: `Analyze this YouTube thumbnail and return ONLY raw JSON (no markdown). 
CRITICAL RULE: For all text fields, strengths, weaknesses, improvements, and descriptions, write in clear, short statements (about 1 to 2 lines per statement) using very simple and easy English. Do not use hard or complex words. Make everything very clear and easy to understand.

Follow this exact structure:
{"thumbnailScore":82,"ctRPotential":"High","strengths":["s1","s2"],"weaknesses":["w1"],"improvements":["i1","i2"],"colorAnalysis":"...","textAnalysis":"...","emotionImpact":"...","facePresence":"...","overallVerdict":"...","heatmapZones":[{"zone":"top-left","focus":"Low","reason":"..."},{"zone":"center","focus":"High","reason":"..."},{"zone":"top-right","focus":"Medium","reason":"..."}]}` }] }],
            generationConfig: { responseMimeType: "application/json" }
        });

        const parsed = JSON.parse(result.response.text());
        try { await fileManager.deleteFile(uploadResult.file.name); } catch (e) { }
        if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
        res.json({ success: true, data: parsed });
    } catch (err) {
        if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
        res.status(500).json({ error: err.message });
    }
});

// ── Main Analysis Worker ──────────────────────────────────────────────────────
async function runAnalysisWorker(jobId, localPath, mimeType, originalName, videoAspect, videoWidth = 0, videoHeight = 0) {
    const job = jobs[jobId];
    const keys = getApiKeys();
    const isShorts = videoAspect === '9:16';
    const thumbnailSize = getThumbnailDimensions(videoAspect, videoWidth, videoHeight);

    const modelNames = [];
    if (process.env.GEMINI_MODEL) modelNames.push(process.env.GEMINI_MODEL);
    modelNames.push("gemini-2.5-flash", "gemini-2.0-flash", "gemini-2.5-pro", "gemini-2.0-flash-lite");
    const uniqueModelNames = [...new Set(modelNames)];

    const prompt = `You are an elite YouTube AI analyst and content coach. Perform the most comprehensive possible analysis of this ${isShorts ? 'YouTube Short' : 'YouTube Video'}. Watch every frame, listen to all audio, transcribe all speech, detect emotions and faces, analyze pacing, editing style, storytelling, humor, visual quality, and everything else.

Also run a realistic YouTube recommendation-system simulation using public creator guidance and observable ranking signals. You do not have access to YouTube's private internal algorithm, so never claim that. Simulate how the video may perform across seed audience testing, CTR, retention, satisfaction, engagement, freshness, topic-match, personalization fit, safety, and rewatch/share signals.

Return ONLY a raw JSON object (absolutely no markdown, no backticks).

CRITICAL RULE FOR ALL TEXT FIELDS, STRATEGIES, REASONINGS, TITLES, DESCRIPTIONS, SUGGESTIONS, AND FEEDBACK:
1. Write useful, deep feedback, but in short scannable points.
2. Each point should be 1 to 2 lines, never a long paragraph.
3. Use simple English or Hinglish-style wording that a beginner can understand.
4. Prefer arrays of short points when a field needs multiple ideas.
5. Keep the information complete, but compact.

Follow this exact structure:

{
  "rating": 8.5,
  "viewsPotential": "High",
  "viewsReasoning": "Detailed reasoning",

  "feedback": {
    "visualQuality": "Detailed visual audit",
    "audioQuality": "Detailed audio audit",
    "hook": "Hook assessment (first 3-10 seconds)",
    "editingStyle": "Pacing, cuts, transitions assessment",
    "improvementSuggestions": ["Improvement 1", "Improvement 2", "Improvement 3"]
  },

  "viralScore": { "overall": 78, "entertainment": 80, "watchability": 75, "shareability": 70, "engagementPotential": 82 },

  "hookAnalysis": {
    "rating": 7,
    "hookText": "What appears/is said in first 5 seconds",
    "retentionPrediction": "Predicted % watching past 10 seconds and why",
    "hookSuggestions": ["Hook idea 1", "Hook idea 2", "Hook idea 3"]
  },

  "retentionMap": [
    { "timestamp": "0:00-0:10", "riskLevel": "Low", "note": "Strong hook" },
    { "timestamp": "0:10-0:30", "riskLevel": "Medium", "note": "Pacing slows" }
  ],

  "emotionAnalysis": {
    "primaryEmotion": "Motivational",
    "toneBreakdown": { "funny": 10, "sad": 5, "motivational": 70, "exciting": 15 },
    "emotionalArc": "How emotion changes throughout the video"
  },

  "profanityDetection": {
    "isClean": true,
    "flaggedWords": [],
    "verdict": "Content is family-friendly"
  },

  "shortsAnalysis": {
    "isSuitable": true,
    "reasoning": "Why suitable or not for Shorts",
    "recommendedDuration": "Ideal duration"
  },

  "faceExpressionAnalysis": {
    "detected": true,
    "emotionalMoments": [
      { "timestamp": "0:05", "emotion": "Excited", "intensity": "High" },
      { "timestamp": "0:30", "emotion": "Serious", "intensity": "Medium" }
    ],
    "peakImpactMoment": "Timestamp and description of strongest facial expression moment",
    "suggestions": ["Suggestion to improve facial expression engagement 1", "Suggestion 2"]
  },

  "voiceEnergyAnalysis": {
    "overallEnergy": "High",
    "averageSpeakingSpeed": "Moderate (around 140 words per minute)",
    "monotoneSections": [
      { "timestamp": "0:15-0:30", "note": "Voice becomes flat here, lacks variation" }
    ],
    "recommendations": ["Be more expressive at 0:15", "Add vocal emphasis on key points"]
  },

  "silenceDetection": {
    "unnecessaryPauses": [
      { "timestamp": "0:08", "duration": "2 seconds", "suggestion": "Cut this pause" },
      { "timestamp": "0:45", "duration": "3 seconds", "suggestion": "Fill with music or cut" }
    ],
    "totalSilenceEstimate": "About 8% of video is unnecessary silence",
    "overallVerdict": "Verdict on silence quality"
  },

  "audioQualityDetailed": {
    "noiseLevel": "Low",
    "echoDetected": false,
    "clarityScore": 85,
    "microphoneQuality": "Good - sounds like a decent USB microphone",
    "backgroundMusicBalance": "Music is slightly too loud at 0:20",
    "recommendations": ["Recommendation 1", "Recommendation 2"]
  },

  "memePotential": {
    "score": 72,
    "clipSuggestions": [
      { "timestamp": "0:12-0:15", "description": "Funny reaction moment", "whyViral": "Relatable expression that works as a meme" },
      { "timestamp": "0:45-0:48", "description": "Unexpected moment", "whyViral": "Surprise element perfect for short clips" }
    ]
  },

  "highlightMoments": [
    { "timestamp": "0:05", "description": "Strong opening statement", "interestScore": 92 },
    { "timestamp": "0:30", "description": "Key insight revealed", "interestScore": 88 },
    { "timestamp": "1:00", "description": "Most engaging moment", "interestScore": 95 }
  ],

  "shortsClipSuggestions": [
    { "startTime": "0:00", "endTime": "0:30", "title": "Suggested Shorts title 1", "viralReason": "Strong hook + quick payoff" },
    { "startTime": "0:45", "endTime": "1:15", "title": "Suggested Shorts title 2", "viralReason": "High-energy moment" }
  ],

  "engagementPrediction": {
    "likes": "2K-5K",
    "comments": "100-300",
    "shares": "50-150",
    "subscribersGained": "20-80",
    "reasoning": "Why these numbers are predicted"
  },

  "replayMoments": [
    { "timestamp": "0:20", "description": "Moment viewers will replay", "reason": "Contains important information delivered quickly" },
    { "timestamp": "0:55", "description": "Another replay-worthy moment", "reason": "Funny/surprising" }
  ],

  "storytellingAnalysis": {
    "introduction": "Assessment of how the intro sets up the video",
    "conflict": "Is there a problem/conflict established?",
    "buildUp": "How tension or interest builds",
    "climax": "The peak moment and how effective it is",
    "ending": "How satisfying and strong the ending is",
    "overallArc": "Overall storytelling effectiveness score and assessment",
    "score": 7
  },

  "humorAnalysis": {
    "funniness": 65,
    "moments": [
      { "timestamp": "0:10", "type": "Relatable joke", "effectiveness": "High" },
      { "timestamp": "0:40", "type": "Self-deprecating humor", "effectiveness": "Medium" }
    ],
    "suggestions": ["Add a callback to the opening joke", "Use more visual comedy"]
  },

  "pacingAnalysis": {
    "overallPace": "Good",
    "tooFastSections": [
      { "timestamp": "0:30-0:35", "note": "Information delivered too fast here" }
    ],
    "tooSlowSections": [
      { "timestamp": "0:50-1:00", "note": "Video drags here, consider cutting" }
    ],
    "recommendations": ["Slow down at 0:30 for clarity", "Cut 0:50-0:55 to improve pacing"]
  },

  "visualQualityDetailed": {
    "lighting": "Good natural lighting, slightly overexposed on right side",
    "colorGrading": "Warm tones, consistent throughout",
    "cameraShake": "Minimal, stable footage",
    "sharpness": "Sharp and in focus",
    "overallAppeal": "Professional looking with minor improvements needed",
    "score": 82
  },

  "backgroundAnalysis": {
    "distractions": [
      { "description": "Clutter visible on left side of frame", "timestamp": "throughout" }
    ],
    "cleanlinessScore": 70,
    "suggestions": ["Remove items from left side", "Add branded background element"]
  },

  "cameraMovementAnalysis": {
    "stability": "Good",
    "excessiveMovements": [
      { "timestamp": "0:20", "description": "Sudden pan that is distracting" }
    ],
    "recommendations": ["Use a tripod for static shots", "Avoid handheld during main talking points"]
  },

  "editingStyleAnalysis": {
    "style": "Fast-paced",
    "characteristics": ["Jump cuts", "Text overlays", "Quick transitions"],
    "confidence": 88,
    "alternativeStyles": ["Could benefit from more cinematic B-roll cuts"]
  },

  "nicheDetector": {
    "primaryNiche": "Education",
    "secondaryNiche": "Tech",
    "confidence": 91,
    "subNiches": ["AI tools", "Productivity", "Self-improvement"],
    "monetizationFit": "High CPM niche"
  },

  "sponsorOpportunityScore": {
    "score": 78,
    "brandFriendliness": "High",
    "potentialBrands": ["Tech companies", "Online course platforms", "Productivity apps"],
    "reasoning": "Clean content, professional delivery, educated audience with high purchasing power"
  },

  "monetizationScore": {
    "cpmPotential": "High ($8-15 CPM estimated)",
    "advertiserFriendliness": "Fully monetizable",
    "revenueEstimate": "$15-80 per 10K views",
    "reasoning": "Tech/Education niche commands premium CPM rates"
  },

  "copyrightRisk": {
    "musicRisk": "Low",
    "visualRisk": "Low",
    "overallRisk": "Low",
    "warnings": [],
    "verdict": "Content appears safe from copyright claims"
  },

  "communityGuidelineRisk": {
    "riskLevel": "Very Low",
    "concerns": [],
    "demonetizationRisk": "Very Low",
    "verdict": "Content fully complies with YouTube community guidelines"
  },

  "similarCreatorAnalysis": {
    "creators": [
      { "name": "Similar Creator Style 1 (based on content type)", "strength": "Better thumbnail CTR", "weakness": "Less in-depth content" },
      { "name": "Similar Creator Style 2", "strength": "Stronger hooks", "weakness": "Less consistent uploads" }
    ],
    "differentiators": "What makes this creator unique",
    "competitiveEdge": "Potential competitive advantage"
  },

  "trendingTopicAnalysis": {
    "matchingTrends": ["Trend 1 this content relates to", "Trend 2"],
    "trendScore": 72,
    "opportunities": ["Could capitalize on trending topic X", "Timing with Y event"]
  },

  "futureTrendPrediction": {
    "upcomingTopics": ["Topic gaining momentum 1", "Topic gaining momentum 2"],
    "contentIdeas": ["Video idea based on upcoming trend 1", "Video idea 2"],
    "timeframe": "These trends expected to peak in next 2-4 weeks"
  },

  "aiVideoCoach": {
    "overallAssessment": "Comprehensive coaching assessment of this video in simple language",
    "topMistakes": ["Mistake 1 explained simply", "Mistake 2", "Mistake 3"],
    "improvementPlan": [
      { "step": 1, "action": "First thing to fix", "impact": "High", "effort": "Low" },
      { "step": 2, "action": "Second thing to fix", "impact": "Medium", "effort": "Medium" },
      { "step": 3, "action": "Third improvement", "impact": "High", "effort": "High" }
    ],
    "encouragement": "Positive note about what the creator is doing well"
  },

  "seriesPlanner": {
    "seriesTitle": "Suggested series name",
    "sequelIdeas": ["Part 2 idea", "Part 3 idea", "Spin-off idea"],
    "episodePlan": [
      { "episode": 1, "title": "This video (current)", "status": "Done" },
      { "episode": 2, "title": "Suggested next episode", "topic": "What to cover" },
      { "episode": 3, "title": "Episode 3 idea", "topic": "What to cover" }
    ]
  },

  "subscriberGrowthPrediction": {
    "thirtyDay": "50-200 subscribers if consistent",
    "ninetyDay": "200-800 subscribers with 3 videos/week",
    "oneYear": "2K-10K subscribers with consistent quality content",
    "reasoning": "Based on niche competitiveness, content quality, and upload frequency assumptions"
  },

  "aiContentCalendar": {
    "weeklyPlan": [
      { "day": "Monday", "contentIdea": "Content idea", "format": "Long video (10-15 min)" },
      { "day": "Wednesday", "contentIdea": "Content idea", "format": "Short (60 sec)" },
      { "day": "Friday", "contentIdea": "Content idea", "format": "Long video (8-12 min)" },
      { "day": "Saturday", "contentIdea": "Content idea", "format": "Short (30-45 sec)" }
    ],
    "consistency": "Recommended upload frequency for this niche"
  },

  "frameSummary": {
    "keyFrames": [
      { "timestamp": "0:00", "description": "Opening frame description", "significance": "Sets tone" },
      { "timestamp": "0:30", "description": "Key moment frame", "significance": "Most impactful visual" }
    ],
    "visualStorytelling": "Assessment of how well visuals tell the story"
  },

  "automaticSummary": {
    "shortSummary": "One paragraph summary of the entire video content",
    "detailedSummary": "Full detailed summary covering all main points discussed",
    "keyPoints": ["Key point 1", "Key point 2", "Key point 3"]
  },

  "aiImprovementScore": {
    "currentScore": 72,
    "potentialScore": 91,
    "improvementGap": 19,
    "keyChangesNeeded": ["Most impactful change 1", "Change 2", "Change 3"],
    "timeToImprove": "Estimated 2-3 hours of re-editing to reach potential score"
  },

  "transcript": "Full verbatim transcript of all speech in the video",
  "autoChapters": [
    { "timestamp": "0:00", "title": "Introduction" },
    { "timestamp": "0:30", "title": "Main Content" }
  ],
  "sceneList": [
    { "timestamp": "0:00-0:05", "description": "Scene description" }
  ],
  "scriptRewrite": "Complete viral-optimized rewrite of the script",
  "ctaSuggestions": ["CTA for likes", "CTA for comments", "CTA for subscribe"],
  "bRollSuggestions": [
    { "timestamp": "0:10", "suggestion": "B-roll idea" }
  ],
  "musicSuggestion": {
    "style": "Energetic",
    "reason": "Why this style fits",
    "examples": ["Style example 1", "Style example 2"]
  },
  "sfxSuggestions": [
    { "timestamp": "0:05", "effect": "Sound effect idea" }
  ],
  "subtitleHighlights": ["Key word 1", "Key word 2", "Key phrase"],

  "growthPrediction": {
    "worstCase": "500-1K views",
    "averageCase": "5K-15K views",
    "bestCase": "50K-200K views",
    "reasoning": "Why these ranges"
  },

  "uploadTiming": {
    "bestDay": "Friday",
    "bestTime": "5:00 PM - 8:00 PM IST",
    "countrySpecific": {
      "India": "5:00 PM - 9:00 PM IST",
      "USA": "2:00 PM - 5:00 PM EST",
      "UK": "6:00 PM - 9:00 PM GMT"
    },
    "reasoning": "Why these times"
  },

  "audienceType": {
    "primary": "Teens (13-24)",
    "secondary": "Young Adults (25-34)",
    "interests": ["Interest 1", "Interest 2"],
    "audienceProfile": "Detailed audience description"
  },

  "competitorInsights": {
    "similarChannelStyle": "What top channels in this niche do",
    "missingElements": ["Missing element 1", "Missing element 2"],
    "inspiredImprovements": ["Improvement 1", "Improvement 2"]
  },

  "abTitleTest": {
    "titleA": "First title option",
    "titleB": "Second title option",
    "predictedWinner": "A",
    "reasoning": "Why A wins"
  },

  "channelGrowthAdvice": {
    "futureVideoIdeas": ["Video idea 1", "Video idea 2", "Video idea 3"],
    "contentStrategy": "Channel growth strategy"
  },

  "metadata": {
    "titles": {
      "english": ["English Title 1 with emojis", "English Title 2 with emojis"],
      "hindi": ["Hindi/Hinglish Title 1 with emojis", "Hindi/Hinglish Title 2 with emojis"]
    },
    "descriptions": [
      "Description option 1 - clickbait style with emojis",
      "Description option 2 - value-packed with emojis",
      "Description option 3 - storytelling style with emojis",
      "Description option 4 - ultra-short Shorts style with emojis"
    ],
    "hashtags": {
      "list": [{ "tag": "#Tag1", "rank": 98 }, { "tag": "#Tag2", "rank": 87 }],
      "recommendedQuantity": "Use 3-5 hashtags"
    },
    "tags": {
      "list": ["Tag 1", "Tag 2", "Tag 3", "Tag 4", "Tag 5"],
      "recommendedQuantity": "Use 10-15 tags"
    }
  },

  "thumbnailPrompt": "Detailed production-grade thumbnail prompt for image generation",

  "algorithmSimulation": {
    "ctrScore": 85,
    "hookStrength": 80,
    "retentionRisk": "Low",
    "algorithmFeedback": "Short simulation summary based on public ranking signals",
    "seedAudienceTest": {
      "passChance": 78,
      "reason": "How likely the first test audience is to keep watching and engage"
    },
    "rankingSignals": {
      "thumbnailCtr": 82,
      "titleMatch": 76,
      "firstThirtySecondsRetention": 74,
      "averageViewDuration": 70,
      "viewerSatisfaction": 78,
      "engagementVelocity": 68,
      "rewatchPotential": 64,
      "sharePotential": 72,
      "topicDemand": 75,
      "freshness": 66,
      "policySafety": 94
    },
    "distributionStages": [
      { "stage": "Seed audience", "score": 78, "verdict": "Likely to pass because the hook is clear" },
      { "stage": "Broader similar viewers", "score": 70, "verdict": "Needs stronger retention after the first drop-off" },
      { "stage": "Browse and Suggested", "score": 64, "verdict": "Thumbnail and title must promise the exact payoff" },
      { "stage": "Search discovery", "score": 72, "verdict": "Good if keywords match the spoken topic and description" }
    ],
    "actionPriorities": [
      "Improve first 5 seconds so more viewers stay.",
      "Make title and thumbnail promise one clear benefit.",
      "Cut slow parts before the first major payoff.",
      "Add a comment question to increase early engagement."
    ]
  },

  "uploadStrategy": {
    "bestTime": "5:00 PM - 8:00 PM IST Weekdays",
    "thumbnailIdea": "Thumbnail description",
    "audienceTarget": "Target demographic",
    "uploadSteps": [
      "Step 1: Upload as Private first.",
      "Step 2: Add all tags before publishing.",
      "Step 3: Add description with 3 hashtags at the end.",
      "Step 4: Add custom thumbnail.",
      "Step 5: Add end screens and cards.",
      "Step 6: Pin a comment with a question to boost engagement.",
      "Step 7: Switch to Public at peak posting time."
    ]
  }
}`;

    let jsonResponse = null;
    let lastKeyError = null;

    for (let k = 0; k < keys.length; k++) {
        const apiKey = keys[k];
        let geminiFileName = null;

        job.logs.push(`🔁 Fallback check: Gemini API key ${k + 1} of ${keys.length}`);

        try {
            const fileManager = new GoogleAIFileManager(apiKey);
            const genAI = new GoogleGenerativeAI(apiKey);

            job.status = 'processing';
            job.progress = 30;
            job.logs.push(`☁️ Uploading video to AI processing engine`);

            const uploadResult = await fileManager.uploadFile(localPath, { mimeType, displayName: originalName });
            geminiFileName = uploadResult.file.name;
            job.logs.push(`✅ Video uploaded successfully`);

            job.progress = 40;
            job.logs.push('🔍 Extracting video metadata (duration, resolution, upload date)');

            let fileState = await fileManager.getFile(geminiFileName);
            let attempts = 0;
            while (fileState.state === "PROCESSING") {
                attempts++;
                await new Promise(r => setTimeout(r, 3000));
                fileState = await fileManager.getFile(geminiFileName);
                if (attempts % 3 === 0) job.logs.push('🎬 Detecting scene changes and key moments');
            }

            if (fileState.state !== "ACTIVE") throw new Error(`Processing failed: ${fileState.state}`);
            job.logs.push('✅ Video ready for full AI audit');

            const phases = [
                '🗣️ Converting speech to text',
                '🌐 Identifying spoken language',
                '🎯 Analyzing hook strength (first 3-5 seconds)',
                '😊 Detecting emotions and tone',
                '📊 Measuring pacing and engagement patterns',
                '🏷️ Extracting topics, keywords, and hashtags',
                '👥 Identifying target audience',
                '📈 Predicting retention performance',
                '🧠 Simulating YouTube recommendation signals',
                '🔎 Checking CTR, watch time, satisfaction, and safety signals',
                '💡 Generating improvement suggestions',
                '📝 Preparing final report'
            ];
            for (const phase of phases) {
                job.logs.push(phase);
                await new Promise(r => setTimeout(r, 600));
            }

            job.status = 'analyzing';
            job.progress = 70;

            let keySuccess = false;
            let generationError = null;

            for (const currentModelName of uniqueModelNames) {
                try {
                    if (uniqueModelNames.indexOf(currentModelName) > 0) {
                        job.logs.push(`Retrying with ${currentModelName}...`);
                        await new Promise(r => setTimeout(r, 2500));
                    }

                    job.logs.push(`Analyzing with model: ${currentModelName}...`);
                    const model = genAI.getGenerativeModel({ model: currentModelName });

                    const result = await model.generateContent({
                        contents: [{ role: 'user', parts: [{ fileData: { fileUri: uploadResult.file.uri, mimeType: uploadResult.file.mimeType } }, { text: prompt }] }],
                        generationConfig: { responseMimeType: "application/json" }
                    });

                    jsonResponse = JSON.parse(result.response.text());

                    // Generate a thumbnail in the same format as the uploaded video/short.
                    if (jsonResponse.thumbnailPrompt) {
                        const hfUrl = await generateHuggingFaceThumbnail(
                            jsonResponse.thumbnailPrompt,
                            jobId,
                            thumbnailSize.aspect,
                            thumbnailSize.width,
                            thumbnailSize.height,
                            job.logs
                        );
                        if (hfUrl) {
                            jsonResponse.thumbnailImageUrl = hfUrl;
                        } else {
                            const enhancedPrompt = buildThumbnailPrompt(jsonResponse.thumbnailPrompt, thumbnailSize.aspect)
                                .replace(/[^\x20-\x7E]/g, ' ')
                                .replace(/\s+/g, ' ')
                                .trim();
                            const seed = Math.floor(Math.random() * 100000);
                            jsonResponse.thumbnailImageUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(enhancedPrompt)}?width=${thumbnailSize.width}&height=${thumbnailSize.height}&nologo=true&enhance=true&safe=true&seed=${seed}`;
                        }
                        jsonResponse.videoAspect = thumbnailSize.aspect;
                        jsonResponse.thumbnailSize = { width: thumbnailSize.width, height: thumbnailSize.height };
                    }

                    job.logs.push(`✅ Analysis complete with ${currentModelName}!`);
                    keySuccess = true;
                    break;
                } catch (err) {
                    generationError = err;
                    job.logs.push(`⚠️ ${currentModelName} failed: ${err.message.substring(0, 80)}`);
                }
            }

            if (geminiFileName) {
                try { await fileManager.deleteFile(geminiFileName); job.logs.push('Gemini storage cleaned up.'); } catch (e) { }
            }

            if (keySuccess) break;
            else throw new Error(generationError ? generationError.message : 'All models failed.');

        } catch (err) {
            lastKeyError = err;
            job.logs.push(`Key #${k + 1} failed: ${err.message}`);
        }
    }

    try {
        if (fs.existsSync(localPath)) { fs.unlinkSync(localPath); job.logs.push('Local file deleted.'); }
        if (jsonResponse) {
            job.progress = 100;
            job.status = 'completed';
            job.result = jsonResponse;
            job.logs.push('✅ Analysis completed');
        } else {
            throw new Error(`All keys failed. Last: ${lastKeyError ? lastKeyError.message : 'Unknown'}`);
        }
    } catch (err) {
        job.status = 'failed';
        job.error = err.message;
        job.logs.push(`❌ ${err.message}`);
    }
}

app.listen(PORT, () => console.log(`YT Analyzer running at http://localhost:${PORT}`));
