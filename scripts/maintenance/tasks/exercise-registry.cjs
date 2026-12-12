/**
 * Exercise Registry — Maintenance Task
 *
 * Four jobs in one run:
 * 1. VERIFY — Check that existing YouTube video links still resolve to a public video
 * 2. ENRICH — Find YouTube videos for exercises missing videoUrl
 * 3. CREATE — Generate new exercise definitions from methodology templates
 * 4. EVALUATE — Check existing exercises for completeness and quality
 *
 * Generated exercises are saved to data/exercises-generated.json.
 * They remain maintenance candidates; exercises.ts currently exports curated exercises only.
 *
 * Uses YouTube Data API v3 (safeSearch=strict, channel whitelist).
 *
 * A broken video link (removed, private or rejected video) is an error and fails the run.
 * When the provider itself is unavailable (missing or rejected key, quota, HTTP errors,
 * timeouts) the video checks are skipped and reported as one warning naming the cause,
 * so an expired credential cannot block the rest of the maintenance run.
 */

const fs = require('fs')
const path = require('path')
const https = require('https')

const name = 'exercise-registry'

/**
 * @param {object} config
 * @returns {Promise<{added: number, updated: number, skipped: number, errors: string[], warnings: string[], providerUnavailable: number}>}
 */
async function run(config) {
  const result = { added: 0, updated: 0, skipped: 0, errors: [], warnings: [], providerUnavailable: 0 }

  // ── 1. Load current exercises ──
  const generatedPath = path.join(config.dataDir, 'exercises-generated.json')
  let generated = []
  if (fs.existsSync(generatedPath)) {
    try {
      generated = JSON.parse(fs.readFileSync(generatedPath, 'utf-8'))
    } catch {
      result.errors.push('Failed to parse exercises-generated.json — leaving existing data untouched')
      return result
    }
  }

  // Load curated exercises (read the .ts file and extract IDs)
  const curatedIds = getCuratedExerciseIds(config)

  // All existing IDs (curated + generated)
  const allExistingIds = new Set([
    ...curatedIds,
    ...generated.map(e => e.id),
  ])

  console.log(`│  Curated: ${curatedIds.length}  Generated: ${generated.length}  Total: ${allExistingIds.size}`)

  // Video mappings for curated and generated exercises are stored separately
  const videoMappingsPath = path.join(config.dataDir, 'exercise-videos.json')
  let videoMappings = {}
  if (fs.existsSync(videoMappingsPath)) {
    try {
      videoMappings = JSON.parse(fs.readFileSync(videoMappingsPath, 'utf-8'))
    } catch {
      result.errors.push('Failed to parse exercise-videos.json — leaving existing data untouched')
      return result
    }
  }

  const needsVideo = generated.filter(e => !e.videoUrl && !videoMappings[e.id])
  const curatedNeedVideo = curatedIds.filter(id => !videoMappings[id])
  const toEnrich = [
    ...curatedNeedVideo.map(id => ({ id, nameEn: getExerciseEnglishName(config, id) })),
    ...needsVideo.map(e => ({ id: e.id, nameEn: e.nameEn })),
  ].filter(e => e.nameEn) // skip if we can't find the English name
  const existingLinks = collectVideoLinks(generated, videoMappings)

  /** Exercises whose video check could not run because YouTube was unavailable */
  const providerSkipped = new Set()
  const warnProviderUnavailable = cause => {
    const count = providerSkipped.size
    result.providerUnavailable = count
    result.warnings.push(
      `YouTube video checks skipped for ${count} exercise${count === 1 ? '' : 's'} (provider unavailable): ${cause}. ` +
      'Video-link validation and enrichment are paused until the YouTube API works again.',
    )
    if (config.verbose && count > 0) console.log(`│    ⊘ Skipped (provider unavailable): ${[...providerSkipped].join(', ')}`)
  }

  if (!config.youtubeApiKey) {
    existingLinks.forEach(link => providerSkipped.add(link.exerciseId))
    toEnrich.forEach(ex => providerSkipped.add(ex.id))
    warnProviderUnavailable('YOUTUBE_API_KEY not set — configure a valid YouTube Data API v3 key')
    console.log('│  ℹ Set YOUTUBE_API_KEY in .env to enable video search')
    return result
  }

  let providerFailure
  async function findVideo(ex, query) {
    if (providerFailure) {
      providerSkipped.add(ex.id)
      return undefined
    }
    try {
      return await searchYouTube(query, config)
    } catch (err) {
      if (err.stopBatch) {
        providerFailure = err.message
        providerSkipped.add(ex.id)
      } else {
        result.errors.push(`Video search failed for ${ex.id}: ${err.message}`)
      }
      return undefined
    }
  }

  // ── 2. VERIFY — existing video links must still point at a public video ──
  if (existingLinks.length > 0) {
    console.log(`│  Verifying ${existingLinks.length} existing video links...`)
    const linksByVideo = new Map()
    for (const link of existingLinks) {
      const videoId = parseVideoId(link.videoUrl)
      if (!videoId) {
        result.errors.push(`Broken video link for ${link.exerciseId}: not a recognised YouTube video URL (${link.videoUrl})`)
        continue
      }
      if (!linksByVideo.has(videoId)) linksByVideo.set(videoId, [])
      linksByVideo.get(videoId).push(link.exerciseId)
    }
    const videoIds = [...linksByVideo.keys()]
    for (let i = 0; i < videoIds.length; i += VIDEOS_PER_REQUEST) {
      const batch = videoIds.slice(i, i + VIDEOS_PER_REQUEST)
      const affected = batch.flatMap(videoId => linksByVideo.get(videoId))
      if (providerFailure) {
        affected.forEach(id => providerSkipped.add(id))
        continue
      }
      try {
        const statuses = await getVideoStatuses(batch, config)
        for (const videoId of batch) {
          const problem = videoProblem(statuses.get(videoId))
          if (!problem) continue
          for (const exerciseId of linksByVideo.get(videoId)) {
            result.errors.push(`Broken video link for ${exerciseId}: YouTube video ${videoId} ${problem}`)
          }
        }
      } catch (err) {
        if (!err.stopBatch) {
          result.errors.push(`Video link check failed for ${affected.join(', ')}: ${err.message}`)
          continue
        }
        providerFailure = err.message
        affected.forEach(id => providerSkipped.add(id))
      }
    }
  }

  // ── 3. ENRICH — find videos for exercises without videoUrl ──
  if (toEnrich.length > 0) {
    console.log(`│  Enriching ${toEnrich.length} exercises with videos...`)

    for (const ex of toEnrich) {
      const video = await findVideo(ex, ex.nameEn + ' football drill')
      if (video) {
        videoMappings[ex.id] = {
          videoUrl: `https://www.youtube.com/watch?v=${video.videoId}`,
          thumbnailUrl: video.thumbnailUrl,
          channelTitle: video.channelTitle,
          fetchedAt: new Date().toISOString(),
        }
        result.updated++
        if (config.verbose) console.log(`│    ✓ ${ex.id}: ${video.channelTitle} — ${video.title}`)
      } else if (video === null) {
        result.skipped++
        if (config.verbose) console.log(`│    ⊘ ${ex.id}: no suitable video found`)
      }
      // Respect API quota — small delay between requests
      if (!providerFailure) await sleep(200)
    }
  } else {
    console.log('│  All exercises already have videos')
  }

  // ── 4. CREATE — generate new exercises from methodology templates ──
  const newExercises = generateNewExercises(allExistingIds)
  if (newExercises.length > 0) {
    // Search videos for each new exercise
    for (const ex of newExercises) {
      if (config.youtubeApiKey) {
        const video = await findVideo(ex, ex.nameEn + ' football drill tutorial')
        if (video) {
          ex.videoUrl = `https://www.youtube.com/watch?v=${video.videoId}`
          ex.thumbnailUrl = video.thumbnailUrl
        }
        if (!providerFailure) await sleep(200)
      }
    }

    // Validate and add to generated list
    for (const ex of newExercises) {
      if (validateExercise(ex)) {
        generated.push(ex)
        result.added++
      } else {
        result.skipped++
        if (config.verbose) console.log(`│    ⊘ Skipped invalid: ${ex.id}`)
      }
    }
  }

  // ── 5. EVALUATE — check existing generated exercises ──
  let incomplete = 0
  for (const ex of generated) {
    if (!ex.videoUrl && videoMappings[ex.id]) {
      ex.videoUrl = videoMappings[ex.id].videoUrl
      ex.thumbnailUrl = videoMappings[ex.id].thumbnailUrl
    }
    if (!ex.nameEn || !ex.descEn) incomplete++
  }
  if (incomplete > 0) {
    console.log(`│  ⚠ ${incomplete} generated exercises are incomplete`)
  }

  // ── 6. Save results ──
  if (!config.dryRun) {
    fs.writeFileSync(videoMappingsPath, JSON.stringify(videoMappings, null, 2))
    fs.writeFileSync(generatedPath, JSON.stringify(generated, null, 2))
    console.log(`│  Saved ${Object.keys(videoMappings).length} video mappings, ${generated.length} generated exercises`)
  } else {
    console.log(`│  [DRY RUN] Would save ${Object.keys(videoMappings).length} video mappings, ${generated.length} generated exercises`)
  }

  if (providerFailure) warnProviderUnavailable(providerFailure)

  return result
}

// ── YouTube Data API v3 ─────────────────────────────────────

const VIDEOS_PER_REQUEST = 50 // videos.list accepts at most 50 ids

/** One entry per exercise and linked video, from the mappings and the generated exercises */
function collectVideoLinks(generated, videoMappings) {
  const links = new Map()
  const add = (exerciseId, videoUrl) => {
    if (typeof videoUrl === 'string' && videoUrl) links.set(`${exerciseId}\n${videoUrl}`, { exerciseId, videoUrl })
  }
  for (const [exerciseId, mapping] of Object.entries(videoMappings)) add(exerciseId, mapping?.videoUrl)
  for (const ex of generated) add(ex.id, ex.videoUrl)
  return [...links.values()]
}

function parseVideoId(videoUrl) {
  try {
    const url = new URL(videoUrl)
    const id = url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v')
    return /^[A-Za-z0-9_-]{1,64}$/.test(id || '') ? id : null
  } catch {
    return null
  }
}

/** Why a linked video is no longer usable, or null when it is fine */
function videoProblem(status) {
  if (!status) return 'was not found (removed, private or never existed)'
  if (status.privacyStatus === 'private') return 'is private'
  if (['deleted', 'failed', 'rejected'].includes(status.uploadStatus)) return `upload is ${status.uploadStatus}`
  return null
}

function providerError(code, retryable = false, status) {
  const guidance = code === 'API_KEY_INVALID'
    ? ' — replace the YOUTUBE_API_KEY GitHub Actions secret with a valid YouTube Data API v3 key'
    : ''
  return Object.assign(new Error(`YouTube API: ${code}${status ? ` (HTTP ${status})` : ''}${guidance}`), {
    code, retryable, stopBatch: true,
  })
}

/**
 * @param {string} query
 * @param {object} config
 * @returns {Promise<{videoId: string, title: string, thumbnailUrl: string, channelTitle: string, channelId: string} | null>}
 */
function searchYouTube(query, config) {
  const params = {
    part: 'snippet',
    q: query,
    type: 'video',
    videoCategoryId: '17', // Sports
    safeSearch: config.youtubeSafeSearch,
    maxResults: String(config.youtubeMaxResultsPerQuery),
  }
  return withRetries(() => requestYouTube('search', params, config, items => {
    // Prefer whitelisted channels
    const whitelist = new Set(config.youtubeChannelWhitelist)
    const preferred = items.find(i => whitelist.has(i.snippet.channelId))
    const best = preferred || items[0]
    if (!best) return null

    return {
      videoId: best.id.videoId,
      title: best.snippet.title,
      thumbnailUrl: best.snippet.thumbnails?.medium?.url ||
                    best.snippet.thumbnails?.default?.url || '',
      channelTitle: best.snippet.channelTitle,
      channelId: best.snippet.channelId,
    }
  }))
}

/**
 * Look up the upload and privacy status of up to 50 videos.
 * Videos that were removed, never existed, or are private are absent from the result.
 * @returns {Promise<Map<string, {uploadStatus?: string, privacyStatus?: string}>>}
 */
function getVideoStatuses(videoIds, config) {
  const params = { part: 'status', id: videoIds.join(','), maxResults: String(VIDEOS_PER_REQUEST) }
  return withRetries(() => requestYouTube('videos', params, config, items => new Map(
    items.filter(item => typeof item?.id === 'string').map(item => [item.id, item.status || {}]),
  )))
}

async function withRetries(request) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await request()
    } catch (err) {
      if (!err.retryable || attempt === 2) throw err
      await sleep(250 * (2 ** attempt))
    }
  }
}

function requestYouTube(endpoint, query, config, readItems) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({ ...query, key: config.youtubeApiKey })

    const url = `https://www.googleapis.com/youtube/v3/${endpoint}?${params}`

    let deadline
    const fail = err => { clearTimeout(deadline); reject(err) }
    const req = https.get(url, (res) => {
      let data = ''
      res.on('data', chunk => {
        data += chunk
        if (data.length > 1024 * 1024) req.destroy(providerError('RESPONSE_TOO_LARGE'))
      })
      res.on('error', () => fail(providerError('RESPONSE_INTERRUPTED', true)))
      res.on('aborted', () => fail(providerError('RESPONSE_INTERRUPTED', true)))
      res.on('end', () => {
        clearTimeout(deadline)
        const status = res.statusCode || 0
        try {
          const json = JSON.parse(data)
          if (json.error || status !== 200) {
            const reason = json.error?.details?.find(detail => detail.reason)?.reason ||
              json.error?.errors?.[0]?.reason || 'REQUEST_FAILED'
            const code = /^[a-zA-Z0-9_]{1,80}$/.test(reason) ? reason : 'REQUEST_FAILED'
            fail(providerError(code, status === 429 || status >= 500, status))
            return
          }
          if (!Array.isArray(json.items)) {
            fail(providerError('INVALID_RESPONSE'))
            return
          }
          resolve(readItems(json.items))
        } catch (err) {
          fail(providerError('INVALID_RESPONSE', status === 429 || status >= 500, status))
        }
      })
    })
    deadline = setTimeout(() => req.destroy(providerError('TIMEOUT', true)), config.youtubeTimeoutMs || 10000)
    req.on('error', err => fail(err.stopBatch ? err : providerError('NETWORK_ERROR', true)))
  })
}

// ── Exercise Generation from Methodology Templates ──────────

const EXERCISE_TEMPLATES = [
  // Coerver — ball mastery
  { prefix: 'gen-tech', category: 'technical', methodology: 'coerver', subSkills: ['ballControl', 'dribbling', 'firstTouch', 'weakFoot', 'shooting', 'shortPass', 'longPass', 'volleys', 'headers', 'turns'] },
  // Physical — UEFA youth
  { prefix: 'gen-phys', category: 'physical', methodology: 'uefa', subSkills: ['agility', 'speed', 'endurance', 'coordination', 'balance', 'flexibility', 'strength', 'power', 'reaction'] },
  // Tactical — Horst Wein
  { prefix: 'gen-tact', category: 'tactical', methodology: 'horstWein', subSkills: ['decisionMaking', 'positioning', 'pressing', 'vision', 'transitions', 'spacing', 'support', 'marking'] },
  // Mental — Dan Abrahams
  { prefix: 'gen-ment', category: 'mental', methodology: 'danAbrahams', subSkills: ['visualization', 'selfTalk', 'focus', 'confidence', 'composure', 'resilience', 'leadership', 'communication'] },
  // Match play
  { prefix: 'gen-match', category: 'matchPlay', methodology: 'horstWein', subSkills: ['1v1Attack', '1v1Defend', 'smallSided', 'setPieces', 'crossing', 'counterAttack', 'keepBall'] },
  // Deep practice — Talent Code
  { prefix: 'gen-deep', category: 'technical', methodology: 'talentCode', subSkills: ['slowRepetition', 'targetPractice', 'isolationDrill', 'errorCorrection'] },
]

const EQUIPMENT_OPTIONS = [
  ['ballOnly'],
  ['ballOnly', 'cones'],
  ['ballOnly', 'wall'],
  ['ballOnly', 'partner'],
  ['cones'],
  ['none'],
]

/**
 * Generate new exercises that don't exist yet.
 * Returns up to 10 per run (to stay within YouTube API budget).
 */
function generateNewExercises(existingIds) {
  const newExercises = []
  const maxPerRun = 10

  for (const template of EXERCISE_TEMPLATES) {
    for (const subSkill of template.subSkills) {
      if (newExercises.length >= maxPerRun) break

      // Generate difficulty variants (1-3)
      for (let diff = 1; diff <= 3; diff++) {
        const id = `${template.prefix}-${subSkill}-d${diff}`
        if (existingIds.has(id)) continue
        if (newExercises.length >= maxPerRun) break

        const nameEn = generateExerciseName(subSkill, diff, template.category)
        const descEn = generateExerciseDescription(subSkill, diff, template.category, template.methodology)

        newExercises.push({
          id,
          nameKey: `ex.gen.${id}`,
          descriptionKey: `ex.gen.${id}.desc`,
          nameEn,
          descEn,
          category: template.category,
          subSkill,
          difficulty: Math.min(diff + 1, 5),
          durationMinutes: [5, 10, 15][diff - 1],
          equipment: EQUIPMENT_OPTIONS[Math.floor(Math.random() * 3)],
          positions: [],
          methodology: template.methodology,
          source: 'generated',
          createdAt: new Date().toISOString(),
        })
      }
    }
    if (newExercises.length >= maxPerRun) break
  }

  return newExercises
}

function generateExerciseName(subSkill, difficulty, category) {
  const diffLabel = ['Beginner', 'Intermediate', 'Advanced'][difficulty - 1]
  const readableName = subSkill
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, s => s.toUpperCase())
    .replace(/1v1/g, '1v1')
    .trim()
  return `${readableName} — ${diffLabel}`
}

function generateExerciseDescription(subSkill, difficulty, category, methodology) {
  const reps = [10, 20, 30][difficulty - 1]
  const duration = [5, 10, 15][difficulty - 1]
  const methodSource = {
    coerver: 'Coerver Coaching method',
    horstWein: 'Horst Wein small-sided games',
    danAbrahams: 'Dan Abrahams 4C model',
    talentCode: 'Deep Practice (Talent Code)',
    uefa: 'UEFA youth development',
  }[methodology] || methodology

  return `Practice ${subSkill.replace(/([A-Z])/g, ' $1').toLowerCase()} for ${duration} minutes. ${reps} reps per set. Based on ${methodSource}.`
}

// ── Validation ──────────────────────────────────────────────

function validateExercise(ex) {
  if (!ex.id || !ex.nameEn || !ex.descEn) return false
  if (!ex.category || !ex.subSkill) return false
  if (!ex.difficulty || ex.difficulty < 1 || ex.difficulty > 5) return false
  if (!ex.durationMinutes || ex.durationMinutes < 1) return false
  if (!Array.isArray(ex.equipment)) return false
  return true
}

// ── Helpers ─────────────────────────────────────────────────

function getCuratedExerciseIds(config) {
  const filePath = path.join(config.srcDir, 'data', 'exercises.ts')
  if (!fs.existsSync(filePath)) return []
  const content = fs.readFileSync(filePath, 'utf-8')
  const ids = []
  const regex = /id:\s*'([^']+)'/g
  let match
  while ((match = regex.exec(content)) !== null) {
    ids.push(match[1])
  }
  return ids
}

function getExerciseEnglishName(config, id) {
  // Read English i18n file and look up the name key
  const enPath = path.join(config.i18nDir, 'en.json')
  if (!fs.existsSync(enPath)) return null
  try {
    const enData = JSON.parse(fs.readFileSync(enPath, 'utf-8'))
    // Find the key pattern: ex.{category}.{name}
    for (const [key, value] of Object.entries(enData)) {
      if (key.startsWith('ex.') && !key.endsWith('.desc')) {
        // Check if this key maps to the exercise ID
        // The mapping pattern: tech-01 → ex.tech.juggling, phys-01 → ex.phys.agilityCourse etc.
        // We need to find by matching the exercise data, but we only have the ID
        // So let's match all names and return by index
      }
    }
    // Simpler: read exercises.ts and find the nameKey for the given ID
    const exercisesPath = path.join(config.srcDir, 'data', 'exercises.ts')
    const content = fs.readFileSync(exercisesPath, 'utf-8')
    const idRegex = new RegExp(`id:\\s*'${id}'[^}]*?nameKey:\\s*'([^']+)'`, 's')
    const match = content.match(idRegex)
    if (match) {
      const nameKey = match[1]
      return enData[nameKey] || null
    }
  } catch { /* ignore */ }
  return null
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

module.exports = { name, run, searchYouTube }
