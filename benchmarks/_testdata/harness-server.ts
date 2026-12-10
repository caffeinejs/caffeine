import { createServer } from 'node:http'

const PORT = parseInt(process.env.PORT ?? '3000', 10)
const STALL = process.env.STALL === '1'

createServer((req, res) => {
  if (req.url === '/health') {
    res.end('ok')
    return
  }
  if (STALL) {
    return
  }
  res.end('ok')
}).listen(PORT, '127.0.0.1')
