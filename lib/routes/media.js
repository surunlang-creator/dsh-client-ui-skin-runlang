// Host routes: the `assets/` manifest, upload intake (POST `_upload`), the
// `uploads/` media prefix and the final asset fallback.
//
// Extracted from lib/index.js in v2.1.8. The fallback is exported separately because
// it is the last resort of the dispatch table, not a prefix route.
import { existsSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { ASSET_DIR, SAFE_NAME } from '../media-types.js'
import { DERIVED_DIR } from '../host-paths.js'
import { derivedOutputName } from '../transcode.js'
import { sendJson, sendText, servePath } from '../http-media.js'
import { receiveUpload, uploadPath } from '../upload.js'
import { listAssets } from './wallpaper.js'

/**
 * v1.8.8: opening clips that belong to the skin. Their copies in `uploads/` (a user
 * may have placed `intro.mp4` there) are still not deletable — the setting points at
 * them, and the UI offers no delete for them either.
 */
const PROTECTED_SPLASH_NAMES = new Set([
  'intro.mp4',
  'loop.mp4',
  'baili.mp4',
  'runlang-loop.mp4',
  'tianlight-bg.mp4',
  'splash-startup.mp4',
])

function isProtectedSplashName(name) {
  const base = name.toLowerCase()
  return PROTECTED_SPLASH_NAMES.has(base) || /^intro-[^/]*\.mp4$/.test(base) || /^loop-[^/]*\.mp4$/.test(base)
}


/**
 * Delete one user upload and its derived transcode. This is the write counterpart
 * of `_upload` and obeys the same containment policy: it can only ever remove a file
 * that resolves inside `UPLOAD_DIR` (never a bundled `assets/` file, an external
 * root, a Wallpaper Engine original, or a hand-crafted path outside the upload dir).
 *
 * Accepts `foo.mp4` or `uploads/foo.mp4`; both are normalised to the basename before
 * the safe-join. Returns a `{ok, status, ...}` envelope so the route maps it 1:1 to
 * the response instead of duplicating status logic.
 */
function deleteUpload(rawName) {
  if (typeof rawName !== 'string' || rawName === '') return { ok: false, status: 400, error: 'name is required' }
  let name = rawName
  try {
    name = decodeURIComponent(name)
  } catch {
    return { ok: false, status: 400, error: 'invalid name' }
  }
  if (name.startsWith('uploads/')) name = name.slice('uploads/'.length)
  // SAFE_NAME alone is not enough: a name may not smuggle a directory separator.
  if (name.includes('/') || name.includes('\\') || SAFE_NAME.test(name) === false) {
    return { ok: false, status: 400, error: 'name must be a safe upload filename' }
  }
  // v1.8.8: the bundled opening clips are part of the skin, not user content. A copy
  // that ended up in uploads/ (e.g. intro.mp4) is still refused, so the UI and the
  // host agree on what is protected.
  if (isProtectedSplashName(name)) {
    return { ok: false, status: 403, error: 'bundled opening media cannot be deleted' }
  }
  const filePath = uploadPath(name)
  if (filePath === null) return { ok: false, status: 400, error: 'invalid upload name' }
  let exists = false
  try {
    exists = statSync(filePath).isFile() === true
  } catch {
    exists = false
  }
  if (exists === false) return { ok: false, status: 404, error: 'upload not found' }
  const removed = []
  try {
    unlinkSync(filePath)
    removed.push('uploads/' + name)
  } catch {
    return { ok: false, status: 500, error: 'cannot delete the upload' }
  }
  // The optional ffmpeg derivative (derived/uploads-<stem>.h264.mp4) is rebuilt on
  // demand, so a missing one is not an error; a present one is removed with the source.
  const derivedName = derivedOutputName(name, 'uploads')
  const derivedPath = join(DERIVED_DIR, derivedName)
  try {
    if (existsSync(derivedPath) && statSync(derivedPath).isFile() === true) {
      unlinkSync(derivedPath)
      removed.push('derived/' + derivedName)
    }
  } catch {
    // a read-only derived directory must not turn a successful delete into a failure
  }
  return { ok: true, status: 200, removed, name }
}

export const exact = {
  _manifest: (ctx, req, res) => {
    sendJson(res, 200, { assets: listAssets() })
  },
  // Upload is the one write endpoint that is not JSON. It runs before the generic
  // GET/HEAD gate and owns its own body limits and response framing.
  _upload: (ctx, req, res, url) => {
    if (req.method !== 'POST') {
      sendText(res, 405, 'method not allowed')
      return
    }
    receiveUpload(req, res, url.searchParams.get('name'), sendJson)
  },
  // User-upload deletion (POST or DELETE). Same-origin guarded by lib/index.js, and
  // strictly scoped to UPLOAD_DIR so built-in/external media can never be removed here.
  _delete: (ctx, req, res, url) => {
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      sendText(res, 405, 'method not allowed')
      return
    }
    const result = deleteUpload(url.searchParams.get('name'))
    if (result.ok === true) sendJson(res, 200, result)
    else sendJson(res, result.status, { ok: false, error: result.error })
  },
}

export const prefix = [
  [
    'uploads/',
    (ctx, req, res, rest) => {
      // User uploads: uploads/<fileName>, served through the same Range pipeline.
      const parts = rest.split('/')
      if (parts.length !== 2) {
        sendText(res, 404, 'not found')
        return
      }
      const filePath = uploadPath(parts[1])
      if (filePath === null) {
        sendText(res, 404, 'not found')
        return
      }
      servePath(req, res, filePath, parts[1])
    },
  ],
]

/** Package-local assets: identical serving, path rooted at assets/. */
export function fallback(req, res, rest) {
  if (rest === '' || rest.includes('/') || SAFE_NAME.test(rest) === false) {
    sendText(res, 404, 'not found')
    return
  }
  let filePath = join(ASSET_DIR, rest)
  // v1.4.0 renamed the bundled loop (qinglan-loop.mp4 -> runlang-loop.mp4). A wallpaper
  // choice saved by 1.3.x still names the old file, so serve the renamed one instead of
  // breaking the user's wallpaper after the upgrade.
  if (existsSync(filePath) === false && rest === 'qinglan-loop.mp4') {
    const renamed = join(ASSET_DIR, 'runlang-loop.mp4')
    if (existsSync(renamed)) filePath = renamed
  }
  servePath(req, res, filePath, rest)
}
