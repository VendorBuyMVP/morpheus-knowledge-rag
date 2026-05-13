import { OpenAIEmbedding } from '@llamaindex/openai'
import { Document, MetadataMode, Settings, VectorStoreIndex } from 'llamaindex'
import { XMLParser } from 'fast-xml-parser'

import { config } from './config.js'
import { loadGithubKnowledgeDocuments } from './github.js'
import type { KnowledgeDocument, QueryResult, SourceType } from './types.js'

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
})

let currentIndex: VectorStoreIndex | null = null
let currentDocuments = 0
let lastIngestedAt: string | undefined
let currentSourceHashes: Record<string, string> = {}

function withTimeout(url: string) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs)

  return {
    controller,
    cleanup: () => clearTimeout(timeout),
    url,
  }
}

async function fetchText(url: string) {
  const request = withTimeout(url)

  try {
    const response = await fetch(request.url, {
      signal: request.controller.signal,
      headers: {
        Accept: 'text/plain, application/xml, text/xml, text/markdown, text/html',
      },
    })

    if (!response.ok) {
      throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`)
    }

    return await response.text()
  } finally {
    request.cleanup()
  }
}

function buildFetchCandidates(url: string) {
  const normalized = url.endsWith('/') ? url.slice(0, -1) : url
  const pathname = new URL(normalized).pathname
  const hasKnownExtension = /\.(md|json|txt|xml|yaml|yml|html)$/i.test(pathname)

  if (normalized === 'https://gitbook.mor.org') {
    return ['https://gitbook.mor.org/meet-morpheus.md']
  }

  if (hasKnownExtension) {
    return [normalized]
  }

  return [`${normalized}.md`, normalized]
}

function extractLinksFromLlms(text: string) {
  return Array.from(text.matchAll(/\[[^\]]+\]\((https?:\/\/[^)]+)\)/g)).map(match => match[1])
}

async function collectSitemapUrls(sitemapUrl: string): Promise<string[]> {
  const xml = await fetchText(sitemapUrl)
  const parsed = xmlParser.parse(xml) as {
    sitemapindex?: { sitemap?: Array<{ loc: string }> | { loc: string } }
    urlset?: { url?: Array<{ loc: string }> | { loc: string } }
  }

  if (parsed.sitemapindex?.sitemap) {
    const sitemaps = Array.isArray(parsed.sitemapindex.sitemap)
      ? parsed.sitemapindex.sitemap
      : [parsed.sitemapindex.sitemap]

    const nestedUrls = await Promise.all(sitemaps.map(item => collectSitemapUrls(item.loc)))
    return nestedUrls.flat()
  }

  if (parsed.urlset?.url) {
    const urls = Array.isArray(parsed.urlset.url) ? parsed.urlset.url : [parsed.urlset.url]
    return urls.map(item => item.loc)
  }

  return []
}

function classifySource(url: string): SourceType {
  if (url.includes('apidocs.mor.org')) {
    return 'apidocs'
  }

  if (url.includes('gitbook.mor.org')) {
    return 'gitbook'
  }

  return 'github'
}

function titleFromUrl(url: string) {
  const pathname = new URL(url).pathname.replace(/\.md$/, '')
  const slug = pathname.split('/').filter(Boolean).pop() || 'home'

  return slug
    .split('-')
    .map(segment => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ')
}

function isAllowedWebsiteSource(url: string) {
  const hostname = new URL(url).hostname

  return hostname === 'apidocs.mor.org' || hostname === 'gitbook.mor.org'
}

function normalizeDocumentText(text: string) {
  const cleaned = text
    .replace(/<img[^>]*>/gi, ' ')
    .replace(/<figure[^>]*>[\s\S]*?<\/figure>/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^>\s*## Documentation Index.*$/gim, ' ')
    .replace(/^>\s*Fetch the complete documentation index at:.*$/gim, ' ')
    .replace(/^>\s*Use this file to discover all available pages before exploring further\..*$/gim, ' ')
    .replace(/\{[%#][\s\S]*?[%#]\}/g, ' ')
    .replace(/\[\[ABBREV_\d+\]\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return cleaned
}

function buildExcerpt(text: string) {
  return normalizeDocumentText(text)
    .replace(/^#+\s*/g, '')
    .slice(0, 280)
    .trim()
}

function hashText(text: string) {
  let hash = 0

  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0
  }

  return hash.toString(16)
}

async function loadWebsiteKnowledgeDocuments(): Promise<KnowledgeDocument[]> {
  const apidocsUrls = await collectSitemapUrls(config.apidocsSitemapUrl)
  const gitbookUrls = await collectSitemapUrls(config.gitbookSitemapUrl)
  const apidocsLlms = extractLinksFromLlms(await fetchText(config.apidocsLlmsUrl))
  const gitbookLlms = extractLinksFromLlms(await fetchText(config.gitbookLlmsUrl))

  const uniqueUrls = Array.from(
    new Set([...apidocsUrls, ...gitbookUrls, ...apidocsLlms, ...gitbookLlms]),
  ).filter(isAllowedWebsiteSource)

  const documents: KnowledgeDocument[] = []

  for (const url of uniqueUrls) {
    const candidates = buildFetchCandidates(url)
    let fetchedUrl: string | null = null
    let text = ''

    for (const candidate of candidates) {
      try {
        text = await fetchText(candidate)
        fetchedUrl = candidate
        break
      } catch (error) {
        if (candidate === candidates[candidates.length - 1]) {
          console.warn(`Skipping ${url}:`, error)
        }
      }
    }

    if (!fetchedUrl) {
      continue
    }

    const normalizedText = normalizeDocumentText(text)

    if (normalizedText.length < 80) {
      continue
    }

    documents.push({
      id: fetchedUrl,
      title: titleFromUrl(fetchedUrl),
      url: url.replace(/\.md$/, ''),
      text: normalizedText,
      sourceType: classifySource(url),
      path: new URL(url).pathname,
    })
  }

  return documents
}

async function collectKnowledgeDocuments() {
  const [websiteDocuments, githubDocuments] = await Promise.all([
    loadWebsiteKnowledgeDocuments(),
    loadGithubKnowledgeDocuments(),
  ])

  return [...websiteDocuments, ...githubDocuments]
}

function buildSourceHashes(documents: KnowledgeDocument[]) {
  return Object.fromEntries(documents.map(document => [document.url, hashText(document.text)]))
}

function toLlamaDocument(document: KnowledgeDocument) {
  return new Document({
    id_: document.id,
    text: document.text,
    metadata: {
      title: document.title,
      url: document.url,
      sourceType: document.sourceType,
      path: document.path || '',
    },
  })
}

export async function ingestKnowledgeBase() {
  if (!config.morpheusApiKey) {
    throw new Error('Missing MORPHEUS_API_KEY for embeddings ingestion.')
  }

  const embedModel = new OpenAIEmbedding({
    apiKey: config.morpheusApiKey,
    baseURL: config.morpheusApiBaseUrl,
    model: config.morpheusEmbedModel,
  })

  const allDocuments = await collectKnowledgeDocuments()
  currentSourceHashes = buildSourceHashes(allDocuments)

  currentIndex = await Settings.withEmbedModel(embedModel, async () =>
    VectorStoreIndex.fromDocuments(allDocuments.map(toLlamaDocument)),
  )

  currentDocuments = allDocuments.length
  lastIngestedAt = new Date().toISOString()

  return {
    documentCount: currentDocuments,
    ingestedAt: lastIngestedAt,
  }
}

export async function refreshKnowledgeBase() {
  const allDocuments = await collectKnowledgeDocuments()
  const nextHashes = buildSourceHashes(allDocuments)
  const changedUrls = Object.keys(nextHashes).filter(url => currentSourceHashes[url] !== nextHashes[url])
  const removedUrls = Object.keys(currentSourceHashes).filter(url => !(url in nextHashes))

  const hasChanges =
    !currentIndex ||
    changedUrls.length > 0 ||
    removedUrls.length > 0 ||
    Object.keys(currentSourceHashes).length !== Object.keys(nextHashes).length

  if (!hasChanges) {
    return {
      updated: false,
      checkedAt: new Date().toISOString(),
      documentCount: currentDocuments,
      ingestedAt: lastIngestedAt,
      changedUrls: [],
      removedUrls: [],
    }
  }

  const result = await ingestKnowledgeBase()

  return {
    updated: true,
    checkedAt: new Date().toISOString(),
    documentCount: result.documentCount,
    ingestedAt: result.ingestedAt,
    changedUrls,
    removedUrls,
  }
}

export async function queryKnowledgeBase(query: string, topK?: number): Promise<QueryResult> {
  if (!currentIndex) {
    return {
      query,
      snippets: [],
      sources: [],
      totalSources: 0,
      warning: 'Knowledge base not ingested yet. Run POST /ingest first.',
      ingestedAt: lastIngestedAt,
    }
  }

  const retriever = currentIndex.asRetriever({
    similarityTopK: topK || config.topK,
  })

  const nodes = await retriever.retrieve({ query })
  const seen = new Set<string>()
  const sources = nodes
    .map(node => {
    const metadata = node.node.metadata as Record<string, string>
    const excerpt = buildExcerpt(node.node.getContent(MetadataMode.NONE))

    if (!excerpt) {
      return null
    }

    const sourceKey = `${metadata.url || ''}::${excerpt}`

    if (seen.has(sourceKey)) {
      return null
    }

    seen.add(sourceKey)

    return {
      title: metadata.title || titleFromUrl(metadata.url || 'https://mor.org'),
      url: metadata.url || 'https://mor.org',
      excerpt,
      score: node.score,
      sourceType: (metadata.sourceType as SourceType) || 'github',
      path: metadata.path || undefined,
    }
  })
    .filter((source): source is NonNullable<typeof source> => Boolean(source))

  return {
    query,
    snippets: sources.map(source => source.excerpt),
    sources,
    totalSources: sources.length,
    ingestedAt: lastIngestedAt,
  }
}

export function getKnowledgeBaseStatus() {
  return {
    ready: Boolean(currentIndex),
    documentCount: currentDocuments,
    ingestedAt: lastIngestedAt,
    trackedSources: Object.keys(currentSourceHashes).length,
  }
}
