import { useEffect, useMemo, useState } from 'react';
import { Plus, Save, Send, Trash2 } from 'lucide-react';
import type { IntakeField, IntakeFormConfig, IntakeSection } from '../../../../src/lib/intakeConfig';

const blankField = (): IntakeField => ({
  id: `question_${Date.now()}`,
  label: 'New question',
  type: 'textarea',
  required: false,
  maxLength: 2500,
});

const blankSection = (): IntakeSection => ({
  id: `section_${Date.now()}`,
  title: 'New Section',
  description: '',
  fields: [blankField()],
});

function slugId(value: string, fallback: string) {
  const slug = value
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((part, index) => {
      const lower = part.toLowerCase();
      return index === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join('');

  return slug || fallback;
}

export default function IntakeFormEditor() {
  const [config, setConfig] = useState<IntakeFormConfig | null>(null);
  const [status, setStatus] = useState<'idle' | 'saving' | 'publishing'>('idle');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/intake-form')
      .then((res) => res.json())
      .then((payload) => setConfig(payload.config))
      .catch((err) => setError(err.message || 'Failed to load intake form.'));
  }, []);

  const questionCount = useMemo(() => {
    return config?.sections.reduce((total, section) => total + section.fields.length, 0) || 0;
  }, [config]);

  const updateConfig = (updater: (current: IntakeFormConfig) => IntakeFormConfig) => {
    setConfig((current) => current ? updater(current) : current);
  };

  const updateSection = (sectionIndex: number, patch: Partial<IntakeSection>) => {
    updateConfig((current) => ({
      ...current,
      sections: current.sections.map((section, index) =>
        index === sectionIndex ? { ...section, ...patch } : section
      ),
    }));
  };

  const updateField = (sectionIndex: number, fieldIndex: number, patch: Partial<IntakeField>) => {
    updateConfig((current) => ({
      ...current,
      sections: current.sections.map((section, sIndex) => {
        if (sIndex !== sectionIndex) return section;
        return {
          ...section,
          fields: section.fields.map((field, fIndex) =>
            fIndex === fieldIndex ? { ...field, ...patch } : field
          ),
        };
      }),
    }));
  };

  const addField = (sectionIndex: number) => {
    updateConfig((current) => ({
      ...current,
      sections: current.sections.map((section, index) =>
        index === sectionIndex ? { ...section, fields: [...section.fields, blankField()] } : section
      ),
    }));
  };

  const removeField = (sectionIndex: number, fieldIndex: number) => {
    updateConfig((current) => ({
      ...current,
      sections: current.sections.map((section, index) =>
        index === sectionIndex
          ? { ...section, fields: section.fields.filter((_, fIndex) => fIndex !== fieldIndex) }
          : section
      ),
    }));
  };

  const addSection = () => {
    updateConfig((current) => ({
      ...current,
      sections: [...current.sections, blankSection()],
    }));
  };

  const removeSection = (sectionIndex: number) => {
    updateConfig((current) => ({
      ...current,
      sections: current.sections.filter((_, index) => index !== sectionIndex),
    }));
  };

  const save = async () => {
    if (!config) return;
    setStatus('saving');
    setMessage('');
    setError('');

    try {
      const response = await fetch('/api/intake-form', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Save failed.');
      setConfig(payload.config);
      setMessage('Saved locally.');
    } catch (err: any) {
      setError(err.message || 'Save failed.');
    } finally {
      setStatus('idle');
    }
  };

  const publish = async () => {
    setStatus('publishing');
    setMessage('');
    setError('');

    try {
      const response = await fetch('/api/intake-form/publish', { method: 'POST' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Publish failed.');
      setMessage(`Published version ${payload.version} to the website.`);
    } catch (err: any) {
      setError(err.message || 'Publish failed.');
    } finally {
      setStatus('idle');
    }
  };

  if (!config) {
    return (
      <div className="mx-auto max-w-6xl px-6 py-8">
        <div className="rounded-xl border border-coach-border bg-coach-card p-10 text-center text-sm font-semibold text-coach-muted">
          Loading intake form...
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <header className="mb-8 flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.12em] text-coach-accent">More · Intake</p>
          <h1 className="mt-1 text-3xl font-extrabold tracking-tight text-coach-ink">Intake Form</h1>
          <p className="mt-1.5 text-sm text-coach-muted">
            Version {config.version} · {config.sections.length} sections · {questionCount} questions
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <button
            onClick={save}
            disabled={status !== 'idle'}
            className="flex items-center gap-2 rounded-lg border border-coach-border bg-coach-card px-4 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-50"
          >
            <Save size={16} />
            {status === 'saving' ? 'Saving...' : 'Save Local'}
          </button>
          <button
            onClick={publish}
            disabled={status !== 'idle'}
            className="flex items-center gap-2 rounded-lg bg-coach-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-50"
          >
            <Send size={16} />
            {status === 'publishing' ? 'Publishing...' : 'Publish To Site'}
          </button>
        </div>
      </header>

      {message && (
        <div className="mb-6 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm font-bold text-emerald-800">
          {message}
        </div>
      )}

      {error && (
        <div className="mb-6 rounded-lg border border-red-200 bg-red-50 p-4 text-sm font-bold text-red-800">
          {error}
        </div>
      )}

      <section className="mb-8 rounded-xl border border-coach-border bg-coach-card p-6">
        <h2 className="text-lg font-extrabold text-coach-ink">Intro Copy</h2>
        <div className="mt-5 grid gap-4">
          <label className="block">
            <span className="text-xs font-bold uppercase tracking-wider text-coach-muted">Eyebrow</span>
            <input
              value={config.intro.eyebrow}
              onChange={(e) => updateConfig((current) => ({ ...current, intro: { ...current.intro, eyebrow: e.target.value } }))}
              className="mt-2 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
            />
          </label>
          <label className="block">
            <span className="text-xs font-bold uppercase tracking-wider text-coach-muted">Title</span>
            <input
              value={config.intro.title}
              onChange={(e) => updateConfig((current) => ({ ...current, intro: { ...current.intro, title: e.target.value } }))}
              className="mt-2 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
            />
          </label>
          <label className="block">
            <span className="text-xs font-bold uppercase tracking-wider text-coach-muted">Description</span>
            <textarea
              value={config.intro.description}
              onChange={(e) => updateConfig((current) => ({ ...current, intro: { ...current.intro, description: e.target.value } }))}
              rows={3}
              className="mt-2 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
            />
          </label>
        </div>
      </section>

      <div className="space-y-6">
        {config.sections.map((section, sectionIndex) => (
          <section key={section.id} className="rounded-xl border border-coach-border bg-coach-card p-6">
            <div className="mb-5 flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
              <div className="grid flex-1 gap-3">
                <input
                  value={section.title}
                  onChange={(e) => updateSection(sectionIndex, { title: e.target.value, id: slugId(e.target.value, section.id) })}
                  className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-lg font-extrabold text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
                />
                <textarea
                  value={section.description}
                  onChange={(e) => updateSection(sectionIndex, { description: e.target.value })}
                  rows={2}
                  className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
                />
              </div>
              <button
                onClick={() => removeSection(sectionIndex)}
                className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700 hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
              >
                <Trash2 size={14} />
                Section
              </button>
            </div>

            <div className="space-y-4">
              {section.fields.map((field, fieldIndex) => (
                <div key={`${section.id}-${fieldIndex}`} className="rounded-lg border border-coach-border bg-coach-surface/70 p-4">
                  <div className="grid gap-3 md:grid-cols-[1fr_130px_120px_120px_auto] md:items-end">
                    <label className="block">
                      <span className="text-xs font-bold uppercase tracking-wider text-coach-muted">Question</span>
                      <input
                        value={field.label}
                        onChange={(e) => updateField(sectionIndex, fieldIndex, {
                          label: e.target.value,
                          id: slugId(e.target.value, field.id),
                        })}
                        className="mt-2 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
                      />
                    </label>
                    <label className="block">
                      <span className="text-xs font-bold uppercase tracking-wider text-coach-muted">Type</span>
                      <select
                        value={field.type}
                        onChange={(e) => updateField(sectionIndex, fieldIndex, { type: e.target.value as IntakeField['type'] })}
                        className="mt-2 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
                      >
                        <option value="textarea">Long answer</option>
                        <option value="text">Short answer</option>
                        <option value="select">Dropdown</option>
                      </select>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink">
                      <input
                        type="checkbox"
                        checked={field.required}
                        onChange={(e) => updateField(sectionIndex, fieldIndex, { required: e.target.checked })}
                        className="accent-coach-accent"
                      />
                      Required
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink">
                      <input
                        type="checkbox"
                        checked={Boolean(field.summary)}
                        onChange={(e) => updateField(sectionIndex, fieldIndex, { summary: e.target.checked })}
                        className="accent-coach-accent"
                      />
                      Summary
                    </label>
                    <button
                      onClick={() => removeField(sectionIndex, fieldIndex)}
                      className="rounded-lg border border-red-200 bg-coach-card p-2 text-red-700 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                      title="Remove question"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  <div className="mt-3 grid gap-3 md:grid-cols-[1fr_140px]">
                    <input
                      value={field.placeholder || ''}
                      onChange={(e) => updateField(sectionIndex, fieldIndex, { placeholder: e.target.value })}
                      placeholder="Placeholder text"
                      className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
                    />
                    <input
                      value={field.maxLength || ''}
                      onChange={(e) => updateField(sectionIndex, fieldIndex, { maxLength: Number(e.target.value) || undefined })}
                      type="number"
                      min={1}
                      placeholder="Max length"
                      className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
                    />
                  </div>
                  {field.type === 'select' && (
                    <textarea
                      value={(field.options || []).map((option) => `${option.label}|${option.value}`).join('\n')}
                      onChange={(e) => updateField(sectionIndex, fieldIndex, {
                        options: e.target.value.split('\n').map((line) => {
                          const [label, value] = line.split('|');
                          return { label: (label || '').trim(), value: (value || label || '').trim() };
                        }).filter((option) => option.label && option.value),
                      })}
                      rows={4}
                      placeholder="One option per line: Label|value"
                      className="mt-3 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
                    />
                  )}
                </div>
              ))}
            </div>

            <button
              onClick={() => addField(sectionIndex)}
              className="mt-4 flex items-center gap-2 rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-xs font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
            >
              <Plus size={14} />
              Add Question
            </button>
          </section>
        ))}
      </div>

      <button
        onClick={addSection}
        className="mt-6 flex items-center gap-2 rounded-lg border border-coach-border bg-coach-card px-4 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
      >
        <Plus size={16} />
        Add Section
      </button>

      <section className="mt-8 rounded-xl border border-coach-border bg-coach-card p-6">
        <h2 className="text-lg font-extrabold text-coach-ink">Pricing Copy</h2>
        <div className="mt-5 grid gap-4">
          <input
            value={config.pricing.title}
            onChange={(e) => updateConfig((current) => ({ ...current, pricing: { ...current.pricing, title: e.target.value } }))}
            className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-lg font-extrabold text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
          />
          <textarea
            value={config.pricing.description}
            onChange={(e) => updateConfig((current) => ({ ...current, pricing: { ...current.pricing, description: e.target.value } }))}
            rows={3}
            className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
          />
          <input
            value={config.pricing.interestLabel}
            onChange={(e) => updateConfig((current) => ({ ...current, pricing: { ...current.pricing, interestLabel: e.target.value } }))}
            className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
          />
          <textarea
            value={config.pricing.acknowledgementLabel}
            onChange={(e) => updateConfig((current) => ({ ...current, pricing: { ...current.pricing, acknowledgementLabel: e.target.value } }))}
            rows={2}
            className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
          />
          <textarea
            value={config.pricing.options.map((option) => `${option.label}|${option.value}`).join('\n')}
            onChange={(e) => updateConfig((current) => ({
              ...current,
              pricing: {
                ...current.pricing,
                options: e.target.value.split('\n').map((line) => {
                  const [label, value] = line.split('|');
                  return { label: (label || '').trim(), value: (value || label || '').trim() };
                }).filter((option) => option.label && option.value),
              },
            }))}
            rows={5}
            className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"
          />
        </div>
      </section>
    </div>
  );
}
