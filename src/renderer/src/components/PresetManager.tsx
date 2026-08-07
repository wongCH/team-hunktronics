import { useState } from 'react';
import type { ChatParams, PromptPreset, ProviderType } from '@shared/types';
import { PRESET_LIMITS } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { PlusIcon, TrashIcon } from './icons';

/**
 * Per-connection prompt and parameter presets (US-601).
 *
 * The form only ever mirrors the bounds the main process enforces; it never enforces them
 * on its own. Every value is re-derived and clamped in `promptPresets.ts` before it is
 * persisted, so a stale or tampered renderer cannot widen a range.
 */
interface Field {
  key: keyof ChatParams;
  label: string;
  min: number;
  max: number;
  step: number;
  hint: string;
}

const FIELDS: Field[] = [
  {
    key: 'temperature',
    label: 'Temperature',
    min: PRESET_LIMITS.minTemperature,
    max: PRESET_LIMITS.maxTemperature,
    step: 0.1,
    hint: 'Higher is more varied.'
  },
  {
    key: 'topP',
    label: 'Top P',
    min: PRESET_LIMITS.minTopP,
    max: PRESET_LIMITS.maxTopP,
    step: 0.05,
    hint: 'Nucleus sampling cutoff.'
  },
  {
    key: 'maxTokens',
    label: 'Max tokens',
    min: PRESET_LIMITS.minMaxTokens,
    max: PRESET_LIMITS.maxMaxTokens,
    step: 1,
    hint: 'Reply length cap.'
  },
  {
    key: 'frequencyPenalty',
    label: 'Frequency penalty',
    min: PRESET_LIMITS.minPenalty,
    max: PRESET_LIMITS.maxPenalty,
    step: 0.1,
    hint: 'Discourages repetition.'
  },
  {
    key: 'presencePenalty',
    label: 'Presence penalty',
    min: PRESET_LIMITS.minPenalty,
    max: PRESET_LIMITS.maxPenalty,
    step: 0.1,
    hint: 'Encourages new topics.'
  }
];

/** Fields a backend accepts. Anything else is dropped main-side, so it is hidden here too. */
const UNSUPPORTED: Partial<Record<ProviderType, Array<keyof ChatParams>>> = {
  anthropic: ['frequencyPenalty', 'presencePenalty']
};

type Draft = Record<keyof ChatParams, string>;

function toDraft(preset: PromptPreset | null): Draft {
  return FIELDS.reduce((acc, field) => {
    acc[field.key] = preset?.[field.key] === undefined ? '' : String(preset[field.key]);
    return acc;
  }, {} as Draft);
}

export function PresetManager({
  connectionId,
  providerType
}: {
  connectionId: string;
  providerType: ProviderType;
}) {
  const presets = useAppStore((s) => s.presets).filter((p) => p.connectionId === connectionId);
  const savePreset = useAppStore((s) => s.savePreset);
  const deletePreset = useAppStore((s) => s.deletePreset);

  const [editing, setEditing] = useState<PromptPreset | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [params, setParams] = useState<Draft>(toDraft(null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hidden = UNSUPPORTED[providerType] ?? [];
  const visible = FIELDS.filter((field) => !hidden.includes(field.key));

  const startEdit = (preset: PromptPreset | null) => {
    setEditing(preset);
    setName(preset?.name ?? '');
    setPrompt(preset?.systemPrompt ?? '');
    setParams(toDraft(preset));
    setError(null);
    setOpen(true);
  };

  const close = () => {
    setOpen(false);
    setEditing(null);
    setError(null);
  };

  const onSave = async () => {
    setBusy(true);
    setError(null);
    try {
      const now = Date.now();
      const numeric: ChatParams = {};
      for (const field of visible) {
        const raw = params[field.key].trim();
        if (raw === '') continue;
        const value = Number(raw);
        if (!Number.isFinite(value)) continue;
        numeric[field.key] = value;
      }
      await savePreset({
        id: editing?.id ?? crypto.randomUUID(),
        connectionId,
        name: name.trim(),
        systemPrompt: prompt,
        ...numeric,
        createdAt: editing?.createdAt ?? now,
        updatedAt: now
      });
      close();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onDelete = async (id: string) => {
    setBusy(true);
    try {
      await deletePreset(id);
      if (editing?.id === id) close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel bg-overlay p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <span className="label !mb-0">Prompt presets</span>
          <p className="text-[11px] text-content-faint mt-1 max-w-md">
            Reusable prompt text and sampling settings for this connection. Preset text is sent as
            a user message — it never replaces an agent&apos;s soul, memory, or policy context.
          </p>
        </div>
        {!open && (
          <button className="btn-outline !py-1.5" onClick={() => startEdit(null)} disabled={busy}>
            <PlusIcon className="w-4 h-4" /> New
          </button>
        )}
      </div>

      {presets.length === 0 && !open && (
        <p className="text-xs text-content-muted py-2">No presets yet.</p>
      )}

      {presets.length > 0 && (
        <ul className="space-y-1.5">
          {presets.map((preset) => (
            <li
              key={preset.id}
              className="flex items-center gap-2 rounded-lg border border-border px-3 py-2"
            >
              <button
                className="min-w-0 flex-1 text-left"
                onClick={() => startEdit(preset)}
                disabled={busy}
              >
                <div className="text-sm truncate">{preset.name}</div>
                <div className="text-[11px] text-content-faint truncate">
                  {visible
                    .filter((field) => preset[field.key] !== undefined)
                    .map((field) => `${field.label} ${preset[field.key]}`)
                    .join(' · ') || 'Provider defaults'}
                </div>
              </button>
              <button
                className="btn-ghost !px-2 text-content-faint hover:text-red-300"
                onClick={() => void onDelete(preset.id)}
                disabled={busy}
                aria-label={`Delete preset ${preset.name}`}
              >
                <TrashIcon className="w-4 h-4" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {open && (
        <div className="space-y-3 border-t border-border pt-3">
          <div>
            <label className="label">Preset name</label>
            <input
              className="field"
              value={name}
              maxLength={PRESET_LIMITS.nameLength}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Terse reviewer"
            />
          </div>

          <div>
            <label className="label">Prompt text (optional)</label>
            <textarea
              className="field min-h-[96px] resize-y"
              value={prompt}
              maxLength={PRESET_LIMITS.systemPromptLength}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Standing instructions to add to every message in this thread…"
            />
            <p className="text-[11px] text-content-faint mt-1">
              Token-shaped text is redacted before this is stored. Never paste a credential here —
              keys belong in the encrypted credential field above.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {visible.map((field) => (
              <div key={field.key}>
                <label className="label">{field.label}</label>
                <input
                  className="field"
                  type="number"
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  value={params[field.key]}
                  onChange={(e) => setParams((p) => ({ ...p, [field.key]: e.target.value }))}
                  placeholder="Provider default"
                />
                <p className="text-[11px] text-content-faint mt-1">
                  {field.hint} {field.min}–{field.max}.
                </p>
              </div>
            ))}
          </div>

          {hidden.length > 0 && (
            <p className="text-[11px] text-content-faint">
              This provider does not accept {hidden.join(' or ')}; those settings are dropped
              before the request is sent.
            </p>
          )}

          {error && (
            <div className="text-xs rounded-lg px-3 py-2 border text-red-300 bg-red-500/10 border-red-500/30">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button className="btn-ghost" onClick={close} disabled={busy}>
              Cancel
            </button>
            <button
              className="btn-primary"
              onClick={() => void onSave()}
              disabled={busy || !name.trim()}
            >
              {editing ? 'Update preset' : 'Create preset'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
