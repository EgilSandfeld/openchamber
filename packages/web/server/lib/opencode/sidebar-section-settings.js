import { z } from 'zod';

const SIDEBAR_BUILTIN_SECTION_IDS = ['pages', 'chats', 'pinned', 'work', 'projects'];
const SIDEBAR_SECTIONS_STORED_MAX = 24 + SIDEBAR_BUILTIN_SECTION_IDS.length;
export const sidebarSectionIdSchema = z.string().trim().min(1).max(64);
const sidebarSectionNameSchema = z.string().trim().min(1).transform((value) => value.slice(0, 60));
const sidebarChips = (values) => z.array(z.unknown()).transform((entries) => (
  [...new Set(entries.flatMap((entry) => {
    const parsed = z.enum(values).safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  }))]
));
const sidebarIdList = (schema) => z.array(z.unknown()).transform((entries) => (
  [...new Set(entries.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  }))]
));
const sidebarIds = sidebarIdList(sidebarSectionIdSchema);
const sidebarProjectIds = sidebarIdList(z.string().trim().min(1).max(4096));
const sidebarFilterValuesSchema = z.object({
  states: sidebarChips(['running', 'needs-answer', 'unread', 'failed', 'looks-done']).catch([]),
  work: sidebarChips(['in-work', 'done']).catch([]),
  pins: sidebarIds.catch([]),
  kinds: sidebarChips(['session', 'worktree', 'space', 'run', 'scheduled']).catch([]),
  links: sidebarChips(['pr', 'issue', 'tracker', 'plan', 'goal']).catch([]),
  projectIds: sidebarProjectIds.catch([]),
  folders: sidebarIds.catch([]),
  activity: z.enum(['any', 'today', 'two-days', 'week', 'stalled']).catch('any'),
  text: z.union([z.string().transform((value) => [value]), z.array(z.unknown())]).transform((entries) => (
    [...new Set(entries.flatMap((entry) => {
      const phrase = z.string().trim().transform((value) => value.slice(0, 100)).safeParse(entry);
      return phrase.success && phrase.data ? [phrase.data] : [];
    }))].slice(0, 12)
  )).catch([]),
}).partial();
const sidebarSectionSchema = z.union([
  z.object({ kind: z.literal('builtin'), id: z.enum(SIDEBAR_BUILTIN_SECTION_IDS) }),
  z.object({
    kind: z.literal('custom'),
    id: sidebarSectionIdSchema,
    name: sidebarSectionNameSchema,
    grouping: z.enum(['time', 'project']).catch('time'),
    filter: sidebarFilterValuesSchema.extend({ exclude: sidebarFilterValuesSchema.optional().catch(undefined) }).catch({}),
    claims: z.boolean().catch(false),
    hideWhenEmpty: z.boolean().catch(true),
  }),
]);

export const sanitizeSidebarSections = (entries) => {
  const result = [];
  const seen = new Set();
  for (const entry of entries) {
    const parsed = sidebarSectionSchema.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.id) || result.length >= SIDEBAR_SECTIONS_STORED_MAX) continue;
    if (parsed.data.kind === 'custom' && SIDEBAR_BUILTIN_SECTION_IDS.includes(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    result.push(parsed.data);
  }
  return result;
};

export const keepOmittedBuiltinSections = (stored, incoming) => {
  const result = [...incoming];
  const has = (id) => result.some((entry) => entry.id === id);
  stored.forEach((entry, index) => {
    if (entry?.kind !== 'builtin' || has(entry.id)) return;
    const previous = stored.slice(0, index).reverse().find((candidate) => has(candidate?.id));
    const at = previous ? result.findIndex((candidate) => candidate.id === previous.id) + 1 : 0;
    result.splice(at, 0, entry);
  });
  return result;
};

export const sanitizeSidebarPinLists = (entries) => {
  const result = [];
  const seen = new Set(['pinned']);
  for (const entry of entries) {
    const parsed = z.object({ id: sidebarSectionIdSchema, name: sidebarSectionNameSchema }).safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.id) || result.length >= 24) continue;
    seen.add(parsed.data.id);
    result.push(parsed.data);
  }
  return result;
};
