const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs').promises;
const { v4: uuidv4 } = require('uuid');
const { spawn } = require('child_process');
const ffmpeg = require('fluent-ffmpeg');

const app = express();
const PORT = process.env.PORT || 3001;

// Configuration
const CONFIG = {
  ENABLE_YT_IMPORT: true,
  REQUIRE_OAUTH_FOR_YT: false,
  MAX_DURATION_SEC: 900, // 15 minutes
  SIGNED_URL_TTL_SEC: 900, // 15 minutes
  OUTPUT_DIR: path.join(__dirname, 'temp_audio'),
  STATIC_DIR: path.join(__dirname, 'static')
};

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static('.'));

// Serve the main HTML file at root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'enhanced-slice-sampler.html'));
});
app.use('/static', express.static(CONFIG.STATIC_DIR));

// In-memory job storage (for demo - use Redis in production)
const jobs = new Map();

// Ensure temp directories exist
async function ensureDirectories() {
  try {
    await fs.access(CONFIG.OUTPUT_DIR);
  } catch {
    await fs.mkdir(CONFIG.OUTPUT_DIR, { recursive: true });
  }
  try {
    await fs.access(CONFIG.STATIC_DIR);
  } catch {
    await fs.mkdir(CONFIG.STATIC_DIR, { recursive: true });
  }
}

// Validate YouTube URL
function validateYouTubeURL(url) {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();
    return (
      hostname === 'www.youtube.com' ||
      hostname === 'youtube.com' ||
      hostname === 'youtu.be' ||
      hostname === 'm.youtube.com'
    );
  } catch {
    return false;
  }
}

// Normalize YouTube URL to standard format
function normalizeYouTubeURL(url) {
  try {
    const videoId = extractVideoId(url);
    if (!videoId) return url;

    // Convert any YouTube URL to standard watch format
    return `https://www.youtube.com/watch?v=${videoId}`;
  } catch {
    return url;
  }
}

// Extract YouTube video ID
function extractVideoId(url) {
  try {
    if (url.includes('youtu.be/')) {
      return url.split('youtu.be/')[1].split('?')[0].split('&')[0];
    } else if (url.includes('youtube.com/watch')) {
      const urlObj = new URL(url);
      return urlObj.searchParams.get('v');
    }
    return null;
  } catch {
    return null;
  }
}

// Helper function to execute yt-dlp command
function execYtDlp(args) {
  return new Promise((resolve, reject) => {
    const process = spawn('yt-dlp', args);
    let stdout = '';
    let stderr = '';

    process.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    process.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    process.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`yt-dlp failed with code ${code}: ${stderr}`));
      }
    });

    process.on('error', (err) => {
      reject(new Error(`Failed to spawn yt-dlp: ${err.message}`));
    });
  });
}

// Process YouTube audio extraction
async function processYouTubeAudio(job) {
  const { id, url, format, start, max_duration, rights_confirmed } = job;

  try {
    // Update job status
    jobs.set(id, { ...job, status: 'running', message: 'Fetching video information...' });

    // Get video duration
    const durationOutput = await execYtDlp(['--print', 'duration', '--no-warnings', url]);
    const videoLength = Math.round(parseFloat(durationOutput));

    if (videoLength > CONFIG.MAX_DURATION_SEC) {
      throw new Error(`Video too long: ${videoLength}s (max: ${CONFIG.MAX_DURATION_SEC}s)`);
    }

    // Update progress
    jobs.set(id, { ...job, status: 'running', message: 'Downloading audio...', progress: 0.3 });

    const outputFileName = `${id}.${format}`;
    const outputPath = path.join(CONFIG.STATIC_DIR, outputFileName);

    // Download and extract audio
    const ytDlpArgs = [
      '--extract-audio',
      '--audio-format', format === 'wav' ? 'wav' : 'mp3',
      '--audio-quality', '0',
      '--no-warnings',
      '--output', outputPath.replace(`.${format}`, '.%(ext)s'),
      url
    ];

    await execYtDlp(ytDlpArgs);

    // Update progress
    jobs.set(id, { ...job, status: 'running', message: 'Processing audio...', progress: 0.7 });

    // Post-process with ffmpeg if needed (trim, resample, etc.)
    if (start > 0 || (max_duration && max_duration < videoLength)) {
      const tempPath = outputPath + '.tmp';
      await new Promise((resolve, reject) => {
        const command = ffmpeg(outputPath)
          .audioChannels(2)
          .audioFrequency(44100)
          .format(format === 'wav' ? 'wav' : 'mp3');

        if (format === 'mp3') {
          command.audioBitrate(192);
        }

        if (start > 0) {
          command.seekInput(start);
        }

        if (max_duration && max_duration < videoLength) {
          command.duration(Math.min(max_duration, videoLength - start));
        }

        command
          .on('end', async () => {
            try {
              await fs.unlink(outputPath);
              await fs.rename(tempPath, outputPath);
              resolve();
            } catch (err) {
              reject(err);
            }
          })
          .on('error', reject)
          .save(tempPath);
      });
    }

    // Generate result
    const stats = await fs.stat(outputPath);
    const audioUrl = `/static/${outputFileName}`;

    // Schedule file cleanup (15 minutes)
    setTimeout(async () => {
      try {
        await fs.unlink(outputPath);
        jobs.delete(id);
      } catch (err) {
        console.error('Cleanup error:', err);
      }
    }, CONFIG.SIGNED_URL_TTL_SEC * 1000);

    // Update job to ready
    const result = {
      status: 'ready',
      audio_url: audioUrl,
      mime: format === 'wav' ? 'audio/wav' : 'audio/mpeg',
      duration_sec: Math.min(videoLength, max_duration || videoLength),
      sample_rate: 44100,
      channels: 2
    };

    jobs.set(id, { ...job, ...result, progress: 1.0 });
    return result;

  } catch (error) {
    console.error('YouTube processing error:', error);
    jobs.set(id, {
      ...job,
      status: 'failed',
      message: error.message,
      error_code: 'TRANSCODE_FAILED'
    });
    throw error;
  }
}

// Routes
app.post('/api/audio/import', async (req, res) => {
  try {
    const { source, url, format = 'mp3', start = 0, max_duration, rights_confirmed } = req.body;

    // Validation
    if (!CONFIG.ENABLE_YT_IMPORT) {
      return res.status(400).json({
        error_code: 'NOT_ALLOWED',
        message: 'YouTube import is disabled'
      });
    }

    if (source !== 'youtube') {
      return res.status(400).json({
        error_code: 'INVALID_SOURCE',
        message: 'Only YouTube source is supported'
      });
    }

    if (!rights_confirmed) {
      return res.status(400).json({
        error_code: 'NO_RIGHTS',
        message: 'Rights confirmation is required'
      });
    }

    if (!url || !validateYouTubeURL(url)) {
      return res.status(400).json({
        error_code: 'INVALID_URL',
        message: 'Invalid YouTube URL'
      });
    }

    const videoId = extractVideoId(url);
    console.log('Extracted video ID:', videoId, 'from URL:', url);
    if (!videoId) {
      return res.status(400).json({
        error_code: 'INVALID_URL',
        message: 'Could not extract video ID from URL'
      });
    }

    // Normalize URL to standard format for yt-dlp compatibility
    const normalizedUrl = normalizeYouTubeURL(url);
    console.log('Normalized URL:', normalizedUrl);

    if (!['mp3', 'wav'].includes(format)) {
      return res.status(400).json({
        error_code: 'INVALID_FORMAT',
        message: 'Format must be mp3 or wav'
      });
    }

    // Create job
    const jobId = uuidv4();
    const job = {
      id: jobId,
      source,
      url: normalizedUrl,
      format,
      start,
      max_duration: max_duration || CONFIG.MAX_DURATION_SEC,
      rights_confirmed,
      status: 'queued',
      created_at: new Date().toISOString()
    };

    jobs.set(jobId, job);

    // Start processing (don't await - run async)
    processYouTubeAudio(job).catch(console.error);

    // Return job ID for polling
    res.json({
      status: 'queued',
      job_id: jobId
    });

  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({
      error_code: 'INTERNAL_ERROR',
      message: 'Internal server error'
    });
  }
});

app.get('/api/audio/jobs/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) {
    return res.status(404).json({
      error_code: 'JOB_NOT_FOUND',
      message: 'Job not found'
    });
  }

  // Return job status
  if (job.status === 'ready') {
    res.json({
      status: job.status,
      audio_url: job.audio_url,
      mime: job.mime,
      duration_sec: job.duration_sec,
      sample_rate: job.sample_rate,
      channels: job.channels
    });
  } else {
    res.json({
      status: job.status,
      message: job.message || '',
      progress: job.progress || 0
    });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    config: {
      youtube_enabled: CONFIG.ENABLE_YT_IMPORT,
      max_duration: CONFIG.MAX_DURATION_SEC
    }
  });
});

// Error handling middleware
app.use((error, req, res, next) => {
  console.error('Unhandled error:', error);
  res.status(500).json({
    error_code: 'INTERNAL_ERROR',
    message: 'Internal server error'
  });
});

// Start server
async function start() {
  await ensureDirectories();
  app.listen(PORT, () => {
    console.log(`🎵 JSampler backend running on port ${PORT}`);
    console.log(`📁 Static files: ${CONFIG.STATIC_DIR}`);
    console.log(`⚙️  YouTube import: ${CONFIG.ENABLE_YT_IMPORT ? 'enabled' : 'disabled'}`);
  });
}

start().catch(console.error);