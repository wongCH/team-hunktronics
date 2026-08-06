import { describe, expect, it } from 'vitest';
import type { Project } from '@shared/types';
import { buildWikiArchiveNote, wikiArchiveSlug } from './wikiArchiveNote';

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'Mobile App',
    description: 'iOS and Android client.',
    repo: 'acme/mobile-app',
    icon: null,
    color: null,
    archived: false,
    sortOrder: 0,
    createdAt: Date.UTC(2026, 0, 15),
    updatedAt: Date.UTC(2026, 0, 15),
    ...overrides
  };
}

describe('buildWikiArchiveNote', () => {
  it('captures dates, outcome, customers, and details in SCHEMA-style frontmatter', () => {
    const note = buildWikiArchiveNote(
      project(),
      {
        outcome: 'Shipped v2 to all customers.',
        customers: 'Acme, Globex',
        details: 'Migrated to Kotlin.'
      },
      Date.UTC(2026, 7, 6)
    );
    expect(note).toContain('title: Mobile App');
    expect(note).toContain('created: 2026-01-15');
    expect(note).toContain('updated: 2026-08-06');
    expect(note).toContain('**Active:** 2026-01-15 – 2026-08-06');
    expect(note).toContain('Shipped v2 to all customers.');
    expect(note).toContain('Acme, Globex');
    expect(note).toContain('Migrated to Kotlin.');
    expect(note).toContain('**Repo:** acme/mobile-app');
  });

  it('falls back to placeholders for missing fields', () => {
    const note = buildWikiArchiveNote(
      project({ repo: null, description: '' }),
      { outcome: '', customers: '', details: '' },
      Date.UTC(2026, 7, 6)
    );
    expect(note).not.toContain('**Repo:**');
    expect(note.match(/_Not recorded\._/g)?.length).toBe(3);
  });

  it('slugifies the project name', () => {
    expect(wikiArchiveSlug(project({ name: 'Mobile App!! v2' }))).toBe('mobile-app-v2');
  });
});
