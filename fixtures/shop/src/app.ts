import express from 'express'
import jwt from 'jsonwebtoken'
import type Database from 'better-sqlite3'

// Intentionally public synthetic credential. Never use for real accounts.
const key = 'upgradence-local-fixture-only'
export const token = (sub: 'alice' | 'bob') =>
  jwt.sign({ sub }, key, { algorithm: 'HS256', noTimestamp: true })

function positive(value: unknown) {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) value = Number(value)
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function createApp(db: Database.Database) {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json())
  app.use(express.urlencoded({ extended: true }))

  app.get('/products', (_, res) => {
    res.json(db.prepare('SELECT * FROM products ORDER BY id').all())
  })
  app.use('/orders', (req, res, next) => {
    try {
      const bearer = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')
      const claims = jwt.verify(bearer?.[1] ?? '', key, { algorithms: ['HS256'] })
      if (typeof claims !== 'string' && ['alice','bob'].includes(claims.sub ?? '')) {
        res.locals.owner = claims.sub
        return next()
      }
    } catch {
      // Invalid tokens and missing credentials have the same public response.
    }
    res.status(401).json({ error: 'unauthorized' })
  })

  const lookup = db.prepare('SELECT * FROM orders WHERE id = ? AND owner = ?')
  const place = db.transaction((owner: string, product: number, qty: number) => {
    const update = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?')
    if (!update.run(qty, product, qty).changes) return null
    const result = db.prepare(`
      INSERT INTO orders (owner,product_id,qty,total_cents,status)
      SELECT ?,id,?,price_cents * ?,'placed' FROM products WHERE id = ?
    `).run(owner, qty, qty, product)
    return lookup.get(result.lastInsertRowid, owner)
  })

  app.post('/orders', (req, res) => {
    const { item } = req.body ?? {}
    const product = positive(item?.productId)
    const qty = positive(item?.qty)
    if (!product || !qty) return res.status(400).json({ error: 'invalid item' })
    const order = place(res.locals.owner, product, qty)
    if (!order) return res.status(409).json({ error: 'unavailable' })
    return res.status(201).json(order)
  })
  app.get('/orders/:id', (req, res) => {
    const order = lookup.get(positive(req.params.id), res.locals.owner)
    if (!order) return res.status(404).json({ error: 'not found' })
    return res.json(order)
  })

  const cancel = db.transaction((id: number, owner: string) => {
    const order = lookup.get(id, owner) as {status:string, qty:number, product_id:number} | undefined
    if (!order) return 404
    if (order.status !== 'placed') return 409
    db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(id)
    db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(order.qty, order.product_id)
    return 204
  })
  app.delete('/orders/:id', (req: express.Request, res: express.Response) => {
    const status = cancel.immediate(positive(req.params.id), res.locals.owner)
    if (status === 204) return res.status(status).end()
    return res.status(status).json({ error: status === 404 ? 'not found' : 'already cancelled' })
  })
  return app
}
