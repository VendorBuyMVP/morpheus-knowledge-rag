import cors from 'cors'
import express from 'express'
import { z } from 'zod'

import { config } from './config.js'
import type { KnowledgeDocKind, KnowledgeDomain } from './types.js'
import { getKnowledgeBaseStatus, ingestKnowledgeBase, queryKnowledgeBase, refreshKnowledgeBase } from './knowledge.js'

const RETRY_AFTER_SECONDS = 30

class QueryTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Query exceeded ${timeoutMs}ms timeout.`)
    this.name = 'QueryTimeoutError'
  }
}

async function withQueryTimeout<T>(promise: Promise<T>, timeoutMs: number) {
  let timeout: NodeJS.Timeout | undefined

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(new QueryTimeoutError(timeoutMs))
    }, timeoutMs)
  })

  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timeout) {
      clearTimeout(timeout)
    }
  }
}

const domainEnumValues = [
  'api',
  'infohub',
  'tokenomics',
  'marketplace',
  'smart-contracts',
  'builders',
  'mrc',
  'security',
  'faq',
  'github',
] as const satisfies readonly KnowledgeDomain[]

const docKindEnumValues = [
  'overview',
  'guide',
  'reference',
  'contract',
  'changelog',
  'deployed-contracts',
  'integration',
  'proposal',
  'faq',
] as const satisfies readonly KnowledgeDocKind[]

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
    domainHints: z.array(z.enum(domainEnumValues)).min(1).max(2).optional(),
    preferredDocKinds: z.array(z.enum(docKindEnumValues)).min(1).max(3).optional(),
    protocolHint: z.string().min(1).max(64).optional(),
    versionHint: z.string().min(1).max(32).optional(),
  })

  const parsed = schema.safeParse(request.body)

  if (!parsed.success) {
    response.status(400).json({
      ok: false,
      error: parsed.error.flatten(),
    })
    return
  }

  const status = getKnowledgeBaseStatus()

  if (!status.ready) {
    response.setHeader('Retry-After', String(RETRY_AFTER_SECONDS))
    response.status(503).json({
      ok: false,
      error: 'Knowledge base is not ready. Run POST /ingest first or enable AUTO_INGEST_ON_START.',
      ...status,
    })
    return
  }

  try {
    const result = await withQueryTimeout(queryKnowledgeBase(parsed.data), config.queryTimeoutMs)
    response.json(result)
  } catch (error) {
    if (error instanceof QueryTimeoutError) {
      response.setHeader('Retry-After', String(RETRY_AFTER_SECONDS))
      response.status(504).json({
        ok: false,
        error: 'Knowledge query timed out. Please retry shortly.',
        timeoutMs: config.queryTimeoutMs,
        ...getKnowledgeBaseStatus(),
      })
      return
    }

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
