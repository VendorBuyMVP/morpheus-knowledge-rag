import cors from 'cors'
import express from 'express'
import { z } from 'zod'

import { config } from './config.js'
import { getKnowledgeBaseStatus, ingestKnowledgeBase, queryKnowledgeBase, refreshKnowledgeBase } from './knowledge.js'

const app = express()

app.use(cors())
app.use(express.json({ limit: '2mb' }))

app.get('/health', (_request, response) => {
  response.json({
    ok: true,
    ...getKnowledgeBaseStatus(),
  })
})

app.post('/ingest', async (_request, response) => {
  try {
    const result = await ingestKnowledgeBase()
    response.json({ ok: true, ...result })
  } catch (error) {
    response.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to ingest knowledge base.',
    })
  }
})

app.post('/refresh', async (_request, response) => {
  try {
    const result = await refreshKnowledgeBase()
    response.json({ ok: true, ...result })
  } catch (error) {
    response.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to refresh knowledge base.',
    })
  }
})

app.post('/query', async (request, response) => {
  const schema = z.object({
    query: z.string().min(1),
    topK: z.number().int().min(1).max(12).optional(),
  })

  const parsed = schema.safeParse(request.body)

  if (!parsed.success) {
    response.status(400).json({
      ok: false,
      error: parsed.error.flatten(),
    })
    return
  }

  try {
    const result = await queryKnowledgeBase(parsed.data.query, parsed.data.topK)
    response.json(result)
  } catch (error) {
    response.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to query knowledge base.',
    })
  }
})

app.listen(config.port, async () => {
  console.log(`Ask Morphy LlamaIndex service listening on ${config.port}`)

  if (config.autoIngestOnStart) {
    try {
      const result = await ingestKnowledgeBase()
      console.log(`Auto-ingested ${result.documentCount} documents at ${result.ingestedAt}`)
    } catch (error) {
      console.error('Auto-ingest failed:', error)
    }
  }
})
