// Serves the production build the way GitHub Pages does: static files under a sub-path.
//   node scripts/serve-dist.cjs [--port 4173] [--base /ember/] [--root dist]
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const port = Number(opt('port', '4173'))
const base = opt('base', '/ember/').replace(/\/?$/, '/')
const dist = path.resolve(opt('root', path.resolve(__dirname, '..', 'dist')))

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (!url.pathname.startsWith(base)) {
      res.writeHead(url.pathname === base.slice(0, -1) ? 301 : 404, { Location: base })
      res.end()
      return
    }
    let rel = decodeURIComponent(url.pathname.slice(base.length)) || 'index.html'
    if (rel.endsWith('/')) rel += 'index.html'
    const file = path.join(dist, rel)
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      // GitHub Pages serves everything with a ten-minute cache.
      'Cache-Control': 'max-age=600',
    })
    fs.createReadStream(file).pipe(res)
  })
  .listen(port, '127.0.0.1', () => console.log(`dist at http://127.0.0.1:${port}${base}`))
