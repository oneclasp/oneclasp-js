import { z } from 'zod';

/**
 * Wire schemas for the OneClasp REST API v1 (spec p.13 + p.37). Field names are the JSON wire names
 * (snake_case). Objects are loose so additive server fields never break older SDKs.
 */
export const Visibility = z.enum(['public', 'unlisted', 'restricted']);
export type Visibility = z.infer<typeof Visibility>;

const ts = z.string();

export const Upload = z.looseObject({
  upload_id: z.string(),
  state: z.string().optional(),
  upload_url: z.string().optional(),
  method: z.enum(['PUT', 'POST']).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  expires_at: ts.optional(),
  reserved_bytes: z.number().int().nonnegative().optional(),
  status_url: z.string().optional(),
  error_code: z.string().nullable().optional(),
  retryable: z.boolean().optional(),
  asset_id: z.string().nullable().optional(),
});
export type Upload = z.infer<typeof Upload>;

export const Project = z.looseObject({
  id: z.string(),
  slug: z.string(),
  title: z.string().optional(),
  type: z.string().optional(),
  status: z.string(),
  visibility: Visibility,
  active_version_id: z.string().nullable().optional(),
  lock_version: z.number().int().nonnegative().optional(),
  url: z.string().nullable().optional(),
  expires_at: ts.nullable().optional(),
  updated_at: ts.optional(),
});
export type Project = z.infer<typeof Project>;

export const Version = z.looseObject({
  id: z.string(),
  project_id: z.string().optional(),
  revision: z.number().int().optional(),
  state: z.string(),
  entrypoint: z.string().nullable().optional(),
  content_hash: z.string().nullable().optional(),
});
export type Version = z.infer<typeof Version>;

export const ProjectEnvelope = z.looseObject({
  project: Project,
  version: Version.nullable().optional(),
  url: z.string().nullable().optional(),
});
export type ProjectEnvelope = z.infer<typeof ProjectEnvelope>;

export const VersionEnvelope = z.looseObject({ version: Version });

export const PublishResult = z.looseObject({
  project: Project,
  url: z.string(),
  version_id: z.string().optional(),
});
export type PublishResult = z.infer<typeof PublishResult>;

export const ProjectPage = z.looseObject({
  data: z.array(Project),
  next_cursor: z.string().nullable(),
});
export type ProjectPage = z.infer<typeof ProjectPage>;

export const Analytics = z.looseObject({
  project_id: z.string(),
  from: z.string(),
  to: z.string(),
  totals: z.record(z.string(), z.number()),
  daily: z.array(z.looseObject({ day: z.string() })).optional(),
});
export type Analytics = z.infer<typeof Analytics>;

export const LeadPage = z.looseObject({
  data: z.array(z.looseObject({ id: z.string(), created_at: ts.optional() })),
  next_cursor: z.string().nullable(),
});
export type LeadPage = z.infer<typeof LeadPage>;

export const Usage = z.looseObject({
  plan: z.string(),
  limits: z.record(z.string(), z.number().nullable()),
  used: z.record(z.string(), z.number()),
  remaining: z.record(z.string(), z.number().nullable()).optional(),
});
export type Usage = z.infer<typeof Usage>;

export const DeleteResult = z.looseObject({
  project_id: z.string(),
  state: z.string(),
  purge_after: ts.nullable().optional(),
});
export type DeleteResult = z.infer<typeof DeleteResult>;

export const ImportSession = z.looseObject({
  id: z.string(),
  provider: z.string(),
  format: z.string().nullable().optional(),
  state: z.string(),
  project_id: z.string().nullable().optional(),
  checksum: z.string().nullable().optional(),
  warnings: z.array(z.unknown()).optional(),
  url: z.string().nullable().optional(),
});
export type ImportSession = z.infer<typeof ImportSession>;
export const ImportEnvelope = z.looseObject({ import: ImportSession });

export const ErrorEnvelope = z.object({
  error: z.object({ code: z.string(), message: z.string(), requestId: z.string().optional(), details: z.unknown().optional() }),
});
