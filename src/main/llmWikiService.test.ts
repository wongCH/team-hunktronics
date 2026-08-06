import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LlmWikiService, withDeadline } from './llmWikiService';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'acp-wiki-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function makeVault(path: string): Promise<void> {
  await fs.mkdir(join(path, 'entities', 'priorities', 'personal'), { recursive: true });
  await fs.mkdir(join(path, 'entities', 'companies'), { recursive: true });
  await fs.mkdir(join(path, 'reviews'), { recursive: true });
  await fs.mkdir(join(path, 'raw'), { recursive: true });
  await fs.writeFile(join(path, 'SCHEMA.md'), '# Rules\n\nAlways ask before writing.');
  await fs.writeFile(join(path, 'identity.md'), '# About me\n\nName: Human User');
  await fs.writeFile(
    join(path, 'index.md'),
    '# Index\n\n## Priorities\n- [[entities/priorities/personal/focus]]\n\n## Projects\n- Project Alpha'
  );
  await fs.writeFile(join(path, 'log.md'), '# Log\n\n## [2026-07-19] query | Current priorities');
  await fs.writeFile(
    join(path, 'entities', 'companies', 'lta.md'),
    `# LTA\n\n${'overview '.repeat(300)}Azure endpoint: ${'transport context '.repeat(1200)}`
  );
  await fs.writeFile(join(path, 'raw', 'secret.md'), 'Do not load this raw file.');
}

describe('LlmWikiService', () => {
  it('finds and validates an existing human-owned vault', async () => {
    const vault = join(dir, 'existing');
    await makeVault(vault);
    const service = new LlmWikiService([vault]);
    const realVault = await fs.realpath(vault);
    expect(await service.status(null)).toMatchObject({ state: 'found', path: realVault });
    expect(await service.status(vault)).toMatchObject({ state: 'ready', path: realVault });
  });

  it('rejects folders without the schema, index, and identity files', async () => {
    const invalid = join(dir, 'invalid');
    await fs.mkdir(invalid);
    expect(await new LlmWikiService([]).inspect(invalid)).toMatchObject({ state: 'invalid' });
  });

  it('creates one reusable LLM-Vault at the selected parent', async () => {
    const service = new LlmWikiService([]);
    const first = await service.create(dir);
    const second = await service.create(dir);
    expect(first).toMatchObject({
      state: 'ready',
      path: await fs.realpath(join(dir, 'LLM-Vault'))
    });
    expect(second.path).toBe(first.path);
    expect(await fs.readFile(join(first.path!, 'identity.md'), 'utf8')).toContain('Human Identity');
  });

  it('loads bounded human context and excludes raw sources', async () => {
    const vault = join(dir, 'vault');
    await makeVault(vault);
    const context = await new LlmWikiService([]).loadContext(
      vault,
      'What is the LTA Azure endpoint?'
    );
    expect(context).toContain('Name: Human User');
    expect(context).toContain('Always ask before writing.');
    expect(context).toContain('Project Alpha');
    expect(context).toContain('entities/companies/lta.md');
    expect(context).toContain('Azure endpoint');
    expect(context).not.toContain('Do not load this raw file.');
    expect(context.length).toBeLessThanOrEqual(8_000);
  });

  it('refuses a path that escapes through an intermediate symlink without failing the run', async () => {
    const vault = join(dir, 'vault');
    await makeVault(vault);
    const outside = join(dir, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(join(outside, 'todos.md'), '# Secret outside file');
    await fs.rm(join(vault, 'reviews'), { recursive: true });
    await fs.symlink(outside, join(vault, 'reviews'));

    // Confinement still holds — the escaping content is never read — but wiki context is
    // optional enrichment, so the caller degrades to no context instead of a failed run.
    const context = await new LlmWikiService([]).loadContext(vault);
    expect(context).toBe('');
    expect(context).not.toContain('Secret outside file');
  });

  it('degrades to no context instead of throwing when the vault cannot be read', async () => {
    const notADirectory = join(dir, 'vault-file');
    await fs.writeFile(notADirectory, 'not a vault');
    await expect(new LlmWikiService([]).loadContext(notADirectory)).resolves.toBe('');

    await expect(new LlmWikiService([]).loadContext(join(dir, 'missing'))).resolves.toBe('');
    await expect(new LlmWikiService([]).loadContext(null)).resolves.toBe('');
  });
});

/** Guards the deadline that stops a slow cloud-backed vault blocking runs:start. */
describe('withDeadline', () => {
  it('passes through work that finishes in time', async () => {
    await expect(withDeadline(Promise.resolve('done'), 1_000, 'work')).resolves.toBe('done');
  });

  it('rejects with a labelled error once the deadline elapses', async () => {
    const stuck = new Promise<string>(() => {
      /* never settles, like a blocked file-provider read */
    });
    await expect(withDeadline(stuck, 10, 'LLM wiki context')).rejects.toThrow(
      /LLM wiki context timed out after 10ms/
    );
  });

  it('propagates the original failure rather than masking it as a timeout', async () => {
    const failing = Promise.reject(new Error('ETIMEDOUT: connection timed out, read'));
    await expect(withDeadline(failing, 1_000, 'work')).rejects.toThrow(/ETIMEDOUT/);
  });
});
