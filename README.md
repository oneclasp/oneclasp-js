# OneClasp for JavaScript

Publish files, pages and built sites as links you control: from the command line, from your code, from GitHub, or by asking an AI tool.

> OneClasp is about to launch. The service at `app.oneclasp.com` starts working on launch day.

You need Node 22 or newer and an API key from Settings, API keys.

```sh
npm install https://github.com/oneclasp/oneclasp-js/releases/download/v0.1.0/oneclasp-sdk-0.1.0.tgz
```

Add `-g` to have the `oneclasp` command everywhere.

## Command line

```sh
oneclasp login                      # asks for the key and never shows it
oneclasp deploy ./dist              # upload and check: a draft nobody can open
oneclasp deploy ./dist --publish    # the same, and live
oneclasp deploy ./dist --project <id> --publish   # new version, same link
oneclasp list --json
oneclasp rollback <project> <version>
oneclasp delete <project> --yes
```

- Nothing goes live without `--publish`.
- `.env` files, `.git`, `node_modules`, private keys and `.npmrc` are never uploaded. You get a line for each one left out.
- `ONECLASP_API_KEY` and `ONECLASP_API_URL` replace the stored values.
- Exit codes: 0 fine, 1 the API said no (the code is printed), 2 wrong usage.

## Code

```ts
import { OneClaspClient, OneClaspApiError } from '@oneclasp/sdk';

const oneclasp = new OneClaspClient({ baseUrl: 'https://app.oneclasp.com', apiKey: process.env.ONECLASP_API_KEY! });

const upload = await oneclasp.createUpload({ name: 'deck.pdf', type: 'application/pdf', size: bytes.length });
await oneclasp.uploadFile(upload, bytes);
await oneclasp.completeUpload(upload.upload_id);
// wait until (await oneclasp.getUpload(upload.upload_id)).state is "approved" or "ready"

const { project, version } = await oneclasp.createProject({ title: 'Deck', type: 'file', uploadId: upload.upload_id });
const live = await oneclasp.publish(project.id, { expectedVersion: project.lock_version!, versionId: version?.id });
console.log(live.url);
```

- Answers are checked with Zod. Field names are the ones the API sends.
- A refusal throws `OneClaspApiError` with `status`, `code`, `requestId` and `retryAfter`.
- 429 and 503 are tried again up to three times with the same `Idempotency-Key`, so nothing happens twice.
- Your key is never sent to the upload address.

## AI tools on your computer

`oneclasp mcp` is a local MCP server. It can publish a folder from your computer, which the hosted server cannot see. It only reads inside the folder it starts in, or `ONECLASP_ROOT`.

```json
{
  "mcpServers": {
    "oneclasp-local": { "command": "oneclasp", "args": ["mcp"], "env": { "ONECLASP_ROOT": "/path/to/your/project" } }
  }
}
```

Run `oneclasp login` first. For everything else, connect the hosted server: see [oneclasp/plugins](https://github.com/oneclasp/plugins).

## GitHub Action

```yaml
- run: npm ci && npm run build
- uses: oneclasp/oneclasp-js@v0.1.0
  with:
    api-key: ${{ secrets.ONECLASP_API_KEY }}
    path: dist
    project: your-project-id
    publish: true
```

It returns `url` and `project-id`.

## Other languages

The REST API is described in OpenAPI 3.1 at `https://app.oneclasp.com/v1/openapi.json`, and [`openapi.json`](openapi.json) here is a copy. Any generator can make a client from it.

Questions: hello@oneclasp.com. Licence: MIT.
