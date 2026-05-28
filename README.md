# LlamaIndex RAG service

Local retrieval service for the Ask Morphy website chatbox.

## What it ingests

- `https://apidocs.mor.org/sitemap.xml`
- `https://gitbook.mor.org/sitemap.xml` (including nested sitemap indexes)
- `https://apidocs.mor.org/llms.txt`
- `https://gitbook.mor.org/llms.txt`
- Configured Morpheus GitHub repositories

## Endpoints

- `GET /health`
- `POST /ingest`
- `POST /query`

`POST /query` fails fast when the in-memory index is not ready and returns `503`
with a JSON body instead of attempting retrieval. Query retrieval is also capped by
`QUERY_TIMEOUT_MS` so hosted deployments can return a structured `504` response
before a platform function timeout leaks to users.

## Local Docker usage

```bash
cp .env.example .env
docker compose up --build
curl -X POST http://127.0.0.1:3401/ingest
curl -X POST http://127.0.0.1:3401/query -H "Content-Type: application/json" -d '{"query":"How do I authenticate with the Morpheus API?"}'
```

## Runtime configuration

- `AUTO_INGEST_ON_START` - run ingestion when the service starts.
- `REQUEST_TIMEOUT_MS` - timeout for individual source fetches during ingestion.
- `QUERY_TIMEOUT_MS` - timeout for user query retrieval before returning `504`.
