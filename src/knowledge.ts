import { OpenAIEmbedding } from '@llamaindex/openai'
import { Document, MetadataMode, Settings, VectorStoreIndex } from 'llamaindex'
import { XMLParser } from 'fast-xml-parser'

import { config } from './config.js'
import { loadGithubKnowledgeDocuments } from './github.js'
import type { KnowledgeDocKind, KnowledgeDocument, KnowledgeDomain, QueryRequest, QueryResult, SourceType } from './types.js'

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
})

let currentIndex: VectorStoreIndex | null = null
let currentDocuments = 0
let lastIngestedAt: string | undefined
let currentSourceHashes: Record<string, string> = {}

const DOMAIN_QUERY_HINTS: Array<{ domain: KnowledgeDomain; keywords: string[] }> = [
  { domain: 'api', keywords: ['api', 'auth', 'authentication', 'sdk', 'model', 'models', 'rate limit', 'pricing', 'embedding', 'chat completion', 'tool calling', 'vision'] },
  { domain: 'tokenomics', keywords: ['tokenomics', 'mor utility', 'emissions', 'capital contract', 'tcm', 'techno capital machine', 'referral', 'pol', 'protocol-owned liquidity', 'capital provider'] },
  { domain: 'marketplace', keywords: ['marketplace', 'api gateway', 'inference marketplace', 'gateway'] },
  { domain: 'smart-contracts', keywords: ['contract', 'contracts', 'deployed contract', 'changelog', 'version', 'solidity', 'distribution protocol', 'builders protocol', 'oft', 'mor20'] },
  { domain: 'builders', keywords: ['builder', 'builders', 'subnet', 'stakers', 'builder api', 'builder emissions', 'agent forge'] },
  { domain: 'mrc', keywords: ['mrc', 'proposal', 'draft', 'pending', 'closed proposal', 'governance proposal'] },
  { domain: 'security', keywords: ['audit', 'bug bounty', 'security', 'protection fund'] },
  { domain: 'faq', keywords: ['faq', 'frequently asked', 'liquidity question'] },
  { domain: 'infohub', keywords: ['what is morpheus', 'morpheus eras', 'contributors', 'governance', 'use cases', 'infohub'] },
  { domain: 'github', keywords: ['repository', 'repo', 'github', 'source code', 'implementation'] },
]

const DOC_KIND_QUERY_HINTS: Array<{ docKind: KnowledgeDocKind; keywords: string[] }> = [
  { docKind: 'changelog', keywords: ['latest', 'version', 'changelog', 'upgraded', 'migration'] },
  { docKind: 'deployed-contracts', keywords: ['address', 'deployed', 'deployment', 'contract address'] },
  { docKind: 'contract', keywords: ['contract', 'function', 'method', 'abi'] },
  { docKind: 'integration', keywords: ['integration', 'sdk', 'cursor', 'langchain', 'vercel ai sdk', 'n8n', 'open web-ui'] },
  { docKind: 'reference', keywords: ['available models', 'list models', 'model list', 'models endpoint', 'active models', 'model ids', 'model names'] },
  { docKind: 'guide', keywords: ['available models', 'viewing models', 'how to view models', 'active models'] },
  { docKind: 'overview', keywords: ['model pricing', 'models pricing', 'model price', 'input price', 'output price', 'per million tokens', 'per 1 million tokens'] },
  { docKind: 'faq', keywords: ['faq', 'question', 'how do i'] },
  { docKind: 'proposal', keywords: ['proposal', 'mrc', 'draft', 'pending'] },
]

const MODEL_CATALOG_SOURCE_BOOSTS: Array<{ pathIncludes: string; boost: number }> = [
  { pathIncludes: '/documentation/models', boost: 0.34 },
  { pathIncludes: '/api-reference/models/list', boost: 0.32 },
  { pathIncludes: '/documentation/how-to/viewing-models', boost: 0.24 },
  { pathIncludes: '/api-reference/models/all-models', boost: 0.18 },
]

const MODEL_PRICING_SOURCE_BOOSTS: Array<{ pathIncludes: string; boost: number }> = [
  { pathIncludes: '/documentation/models/pricing', boost: 0.4 },
  { pathIncludes: '/documentation/models/rate-limits', boost: 0.2 },
  { pathIncludes: '/documentation/models', boost: 0.08 },
]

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

function classifyDomain(url: string, sourceType: SourceType): KnowledgeDomain {
  if (sourceType === 'github') {
    return 'github'
  }

  const pathname = new URL(url).pathname.toLowerCase()

  if (pathname.startsWith('/api-reference') || pathname.startsWith('/documentation/')) {
    return 'api'
  }

  if (pathname.startsWith('/builders')) {
    return 'builders'
  }

  if (pathname.startsWith('/tokenomics')) {
    return 'tokenomics'
  }

  if (pathname.startsWith('/morpheus-inference-marketplace')) {
    return 'marketplace'
  }

  if (pathname.startsWith('/smart-contracts')) {
    return 'smart-contracts'
  }

  if (pathname.startsWith('/mrc')) {
    return 'mrc'
  }

  if (pathname.startsWith('/security-audits')) {
    return 'security'
  }

  if (pathname.startsWith('/faqs')) {
    return 'faq'
  }

  return 'infohub'
}

function classifyDocKind(url: string, domain: KnowledgeDomain): KnowledgeDocKind {
  const pathname = new URL(url).pathname.toLowerCase()

  if (pathname.includes('/changelog')) {
    return 'changelog'
  }

  if (pathname.includes('/deployed-contracts')) {
    return 'deployed-contracts'
  }

  if (pathname.includes('/contracts/')) {
    return 'contract'
  }

  if (pathname.includes('/integrations/')) {
    return 'integration'
  }

  if (domain === 'mrc') {
    return 'proposal'
  }

  if (domain === 'faq') {
    return 'faq'
  }

  if (pathname.includes('/guides/') || pathname.includes('/get-started/') || pathname.includes('/how-to/')) {
    return 'guide'
  }

  if (pathname.includes('/api-reference/')) {
    return 'reference'
  }

  return 'overview'
}

function inferProtocol(url: string) {
  const pathname = new URL(url).pathname.toLowerCase()

  if (pathname.includes('/builders-protocol')) {
    return 'builders-protocol'
  }

  if (pathname.includes('/distribution-protocol')) {
    return 'distribution-protocol'
  }

  if (pathname.includes('/compute-protocol')) {
    return 'compute-protocol'
  }

  if (pathname.includes('/mor-oft')) {
    return 'mor-oft'
  }

  if (pathname.includes('/mor-20')) {
    return 'mor20'
  }

  return undefined
}

function inferVersion(url: string) {
  const pathname = new URL(url).pathname.toLowerCase()
  const match = pathname.match(/\/(v\d+)(?:-protocol)?\b/)
  return match?.[1]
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

function inferDomainsFromQuery(query: string) {
  const lowerQuery = query.toLowerCase()
  const inferredDomains = DOMAIN_QUERY_HINTS.filter(({ keywords }) =>
    keywords.some(keyword => lowerQuery.includes(keyword)),
  ).map(({ domain }) => domain)

  if (isModelCatalogQuery(query) || isModelPricingQuery(query)) {
    return uniqueValues<KnowledgeDomain>(['api', 'marketplace', ...inferredDomains]).slice(0, 2)
  }

  return inferredDomains.slice(0, 2)
}

function inferDocKindsFromQuery(query: string) {
  const lowerQuery = query.toLowerCase()
  const inferredDocKinds = DOC_KIND_QUERY_HINTS.filter(({ keywords }) =>
    keywords.some(keyword => lowerQuery.includes(keyword)),
  ).map(({ docKind }) => docKind)

  if (isModelPricingQuery(query)) {
    return uniqueValues<KnowledgeDocKind>(['overview', 'reference', ...inferredDocKinds]).slice(0, 3)
  }

  if (isModelCatalogQuery(query)) {
    return uniqueValues<KnowledgeDocKind>(['reference', 'guide', 'overview', ...inferredDocKinds]).slice(0, 3)
  }

  return inferredDocKinds.slice(0, 3)
}

function uniqueValues<T extends string>(values: T[]) {
  return Array.from(new Set(values))
}

function isModelCatalogQuery(query: string) {
  const lowerQuery = query.toLowerCase()
  const mentionsModels = /\bmodels?\b/.test(lowerQuery)
  const asksForPricing = isModelPricingQuery(query)
  const asksForCatalog =
    lowerQuery.includes('available') ||
    lowerQuery.includes('list') ||
    lowerQuery.includes('supported') ||
    lowerQuery.includes('active') ||
    lowerQuery.includes('model ids') ||
    lowerQuery.includes('model names') ||
    lowerQuery.includes('what models') ||
    lowerQuery.includes('which models')
  const mentionsInferenceApi =
    lowerQuery.includes('inference gateway') ||
    lowerQuery.includes('api gateway') ||
    lowerQuery.includes('inference api') ||
    lowerQuery.includes('morpheus api') ||
    lowerQuery.includes('models endpoint') ||
    lowerQuery.includes('/models')

  return !asksForPricing && mentionsModels && asksForCatalog && mentionsInferenceApi
}

function isModelPricingQuery(query: string) {
  const lowerQuery = query.toLowerCase()
  const mentionsModel =
    /\bmodels?\b/.test(lowerQuery) ||
    /\b(glm|kimi|qwen|llama|minimax|gemma|mistral|venice|hermes|arcee|gpt-oss)/.test(lowerQuery)
  const asksForPricing =
    lowerQuery.includes('pricing') ||
    lowerQuery.includes('price') ||
    lowerQuery.includes('cost') ||
    lowerQuery.includes('input price') ||
    lowerQuery.includes('output price') ||
    lowerQuery.includes('per million') ||
    lowerQuery.includes('per 1 million')

  return mentionsModel && asksForPricing
}

function getModelCatalogSourceBoost(path?: string) {
  if (!path) {
    return 0
  }

  const lowerPath = path.toLowerCase()

  if (lowerPath.includes('/documentation/models/pricing') || lowerPath.includes('/documentation/models/rate-limits')) {
    return 0
  }

  return MODEL_CATALOG_SOURCE_BOOSTS.find(({ pathIncludes }) => lowerPath.includes(pathIncludes))?.boost ?? 0
}

function getModelPricingSourceBoost(path?: string) {
  if (!path) {
    return 0
  }

  const lowerPath = path.toLowerCase()
  return MODEL_PRICING_SOURCE_BOOSTS.find(({ pathIncludes }) => lowerPath.includes(pathIncludes))?.boost ?? 0
}

function inferProtocolFromQuery(query: string) {
  const lowerQuery = query.toLowerCase()

  if (lowerQuery.includes('builders protocol') || lowerQuery.includes('builders contract')) {
    return 'builders-protocol'
  }

  if (lowerQuery.includes('distribution protocol') || lowerQuery.includes('depositpool') || lowerQuery.includes('distributor')) {
    return 'distribution-protocol'
  }

  if (lowerQuery.includes('compute protocol')) {
    return 'compute-protocol'
  }

  return undefined
}

function inferVersionFromQuery(query: string) {
  const match = query.toLowerCase().match(/\bv(\d+)\b/)
  return match ? `v${match[1]}` : undefined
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

    const sourceType = classifySource(url)
    const domain = classifyDomain(url, sourceType)

    documents.push({
      id: fetchedUrl,
      title: titleFromUrl(fetchedUrl),
      url: url.replace(/\.md$/, ''),
      text: normalizedText,
      sourceType,
      path: new URL(url).pathname,
      domain,
      docKind: classifyDocKind(url, domain),
      protocol: inferProtocol(url),
      version: inferVersion(url),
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
      domain: document.domain,
      docKind: document.docKind,
      protocol: document.protocol || '',
      version: document.version || '',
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

export async function queryKnowledgeBase({
  query,
  topK,
  domainHints,
  preferredDocKinds,
  protocolHint,
  versionHint,
}: QueryRequest): Promise<QueryResult> {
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

  const appliedDomains = domainHints?.length ? domainHints : inferDomainsFromQuery(query)
  const appliedDocKinds = preferredDocKinds?.length ? preferredDocKinds : inferDocKindsFromQuery(query)
  const appliedProtocol = protocolHint || inferProtocolFromQuery(query)
  const appliedVersion = versionHint || inferVersionFromQuery(query)
  const isModelCatalogRequest = isModelCatalogQuery(query)
  const isModelPricingRequest = isModelPricingQuery(query)

  const retriever = currentIndex.asRetriever({
    similarityTopK: Math.max((topK || config.topK) * 4, 12),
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

      const semanticScore = node.score ?? 0
      const domain = metadata.domain as KnowledgeDomain | undefined
      const docKind = metadata.docKind as KnowledgeDocKind | undefined
      const protocol = metadata.protocol || undefined
      const version = metadata.version || undefined

      let weightedScore = semanticScore

      if (domain && appliedDomains.includes(domain)) {
        weightedScore += 0.18
      }

      if (docKind && appliedDocKinds.includes(docKind)) {
        weightedScore += 0.12
      }

      if (protocol && appliedProtocol && protocol === appliedProtocol) {
        weightedScore += 0.12
      }

      if (version && appliedVersion && version === appliedVersion) {
        weightedScore += 0.08
      }

      if (appliedDocKinds.includes('changelog') && docKind === 'contract') {
        weightedScore += 0.04
      }

      if (appliedDomains.includes('api') && metadata.sourceType === 'apidocs') {
        weightedScore += 0.06
      }

      if (isModelCatalogRequest) {
        weightedScore += getModelCatalogSourceBoost(metadata.path)
      }

      if (isModelPricingRequest) {
        weightedScore += getModelPricingSourceBoost(metadata.path)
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
        score: weightedScore,
        sourceType: (metadata.sourceType as SourceType) || 'github',
        path: metadata.path || undefined,
        domain,
        docKind,
        protocol,
        version,
      }
    })
    .filter((source): source is NonNullable<typeof source> => Boolean(source))
    .sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
    .slice(0, topK || config.topK)

  return {
    query,
    snippets: sources.map(source => source.excerpt),
    sources,
    totalSources: sources.length,
    ingestedAt: lastIngestedAt,
    appliedDomains,
    appliedDocKinds,
    appliedProtocol,
    appliedVersion,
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
