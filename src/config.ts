const DEFAULT_REPOS = [
  'https://github.com/MorpheusAIs/Docs',
  'https://github.com/MorpheusAIs/Morpheus-Lumerin-Node',
  'https://github.com/MorpheusAIs/morpheus-chatbot',
  'https://github.com/MorpheusAIs/morpheus-knowledge-agent',
]

function parseBoolean(value: string | undefined, fallback: boolean) {
  if (!value) {
    return fallback
  }

  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
}

function parseNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function parseList(value: string | undefined, fallback: string[]) {
  if (!value) {
    return fallback
  }

  return value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
}

export const config = {
  port: parseNumber(process.env.PORT, 3401),
  autoIngestOnStart: parseBoolean(process.env.AUTO_INGEST_ON_START, false),
  morpheusApiKey: process.env.MORPHEUS_API_KEY || '',
  morpheusApiBaseUrl: process.env.MORPHEUS_API_BASE_URL || 'https://api.mor.org/api/v1',
  morpheusEmbedModel: process.env.MORPHEUS_EMBED_MODEL || 'text-embedding-3-small',
  apidocsSitemapUrl: process.env.MORPHEUS_APIDOCS_SITEMAP_URL || 'https://apidocs.mor.org/sitemap.xml',
  apidocsLlmsUrl: process.env.MORPHEUS_APIDOCS_LLMS_URL || 'https://apidocs.mor.org/llms.txt',
  gitbookSitemapUrl: process.env.MORPHEUS_GITBOOK_SITEMAP_URL || 'https://gitbook.mor.org/sitemap.xml',
  gitbookLlmsUrl: process.env.MORPHEUS_GITBOOK_LLMS_URL || 'https://gitbook.mor.org/llms.txt',
  githubRepos: parseList(process.env.MORPHEUS_GITHUB_REPOS, DEFAULT_REPOS),
  githubToken: process.env.GITHUB_TOKEN || '',
  topK: parseNumber(process.env.TOP_K, 6),
  githubMaxFilesPerRepo: parseNumber(process.env.GITHUB_MAX_FILES_PER_REPO, 50),
  requestTimeoutMs: parseNumber(process.env.REQUEST_TIMEOUT_MS, 20000),
  queryTimeoutMs: parseNumber(process.env.QUERY_TIMEOUT_MS, 8000),
}
