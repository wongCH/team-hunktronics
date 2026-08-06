import type { Project } from '@shared/types';

export interface ArchiveDetails {
  outcome: string;
  customers: string;
  details: string;
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** lowercase-hyphenated, matching this vault's SCHEMA.md file-naming convention. */
export function wikiArchiveSlug(project: Project): string {
  return (
    project.name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project'
  );
}

/**
 * A wiki entity page following this vault's SCHEMA.md conventions (frontmatter + sections).
 * Agent Control Panel never writes this into the vault itself; it's generated for a human to
 * paste in and file under index.md/log.md themselves.
 */
export function buildWikiArchiveNote(
  project: Project,
  form: ArchiveDetails,
  now: number = Date.now()
): string {
  const created = isoDate(project.createdAt);
  const archived = isoDate(now);
  const lines = [
    '---',
    `title: ${project.name}`,
    `created: ${created}`,
    `updated: ${archived}`,
    'type: entity',
    'tags: [project, archived]',
    '---',
    '',
    `# ${project.name}`,
    '',
    `**Status:** Archived on ${archived}`,
    `**Active:** ${created} – ${archived}`
  ];
  if (project.repo) lines.push(`**Repo:** ${project.repo}`);
  lines.push(
    '',
    '## Key Outcome',
    form.outcome.trim() || '_Not recorded._',
    '',
    '## Customers / Users',
    form.customers.trim() || '_Not recorded._',
    '',
    '## Details'
  );
  const details = [project.description.trim(), form.details.trim()].filter(Boolean).join('\n\n');
  lines.push(details || '_Not recorded._');
  return lines.join('\n');
}
