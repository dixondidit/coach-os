import React, { useMemo, useState } from 'react';
import { Turnstile } from '@marsidev/react-turnstile';
import { PUBLIC_TURNSTILE_SITE_KEY } from 'astro:env/client';
import { brandingFromDocument, normalizeCoachBranding, type CoachBranding } from '../lib/coachBranding';
import type { IntakeField, IntakeFormConfig } from '../lib/intakeConfig';
import { getIntakeFields } from '../lib/intakeConfig';

type IntakeFormProps = {
  token: string;
  config: IntakeFormConfig;
  prospectName?: string;
  prospectEmail?: string;
  branding?: CoachBranding;
  turnstileRequired?: boolean;
};

type ContactData = {
  name: string;
  email: string;
  phone: string;
};

function TextInput({
  label,
  name,
  value,
  type = 'text',
  required = false,
  onChange,
}: {
  label: string;
  name: keyof ContactData;
  value: string;
  type?: string;
  required?: boolean;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
}) {
  return (
    <label className="block">
      <span className="block text-sm font-bold text-slate-800">{label}</span>
      <input
        name={name}
        type={type}
        value={value}
        onChange={onChange}
        required={required}
        className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-950 shadow-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-200"
      />
    </label>
  );
}

function IntakeFieldControl({
  field,
  value,
  onChange,
}: {
  field: IntakeField;
  value: string;
  onChange: (id: string, value: string) => void;
}) {
  const className = 'mt-2 w-full rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-950 shadow-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-200';

  return (
    <label className="block">
      <span className="block text-sm font-bold text-slate-800">{field.label}</span>
      {field.type === 'select' ? (
        <select
          value={value}
          onChange={(e) => onChange(field.id, e.target.value)}
          required={field.required}
          className={className}
        >
          <option value="">Select one</option>
          {(field.options || []).map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      ) : field.type === 'text' ? (
        <input
          value={value}
          onChange={(e) => onChange(field.id, e.target.value)}
          required={field.required}
          maxLength={field.maxLength || 500}
          placeholder={field.placeholder}
          className={className}
        />
      ) : (
        <textarea
          value={value}
          onChange={(e) => onChange(field.id, e.target.value)}
          required={field.required}
          rows={4}
          maxLength={field.maxLength || 2500}
          placeholder={field.placeholder}
          className={className}
        />
      )}
    </label>
  );
}

export default function IntakeForm(props: IntakeFormProps) {
  const branding = useMemo(
    () => normalizeCoachBranding(props.branding ?? brandingFromDocument()),
    [props.branding],
  );
  const siteKey = PUBLIC_TURNSTILE_SITE_KEY || '';
  const showTurnstile = props.turnstileRequired !== false;
  const fields = useMemo(() => getIntakeFields(props.config), [props.config]);
  const [contact, setContact] = useState<ContactData>({
    name: props.prospectName || '',
    email: props.prospectEmail || '',
    phone: '',
  });
  const [answers, setAnswers] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((field) => [field.id, '']))
  );
  const [pricingInterest, setPricingInterest] = useState('');
  const [pricingAck, setPricingAck] = useState(false);
  const [consent, setConsent] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [status, setStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState('');

  const handleContactChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setContact((current) => ({ ...current, [name]: value }));
  };

  const handleAnswerChange = (id: string, value: string) => {
    setAnswers((current) => ({ ...current, [id]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatus('loading');
    setErrorMessage('');

    try {
      const response = await fetch('/api/intake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: props.token,
          ...contact,
          answers,
          pricingInterest,
          pricingAck,
          consent,
          cf_turnstile_token: turnstileToken,
          confirm_email: confirmEmail,
        }),
      });

      const result = await response.json() as { error?: string };

      if (!response.ok) {
        setStatus('error');
        setErrorMessage(result.error || 'Something went wrong. Please try again.');
        return;
      }

      setStatus('success');
    } catch (error) {
      console.error('Intake submission failed:', error);
      setStatus('error');
      setErrorMessage('An error occurred. Please try again.');
    }
  };

  if (status === 'success') {
    return (
      <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-8 text-center shadow-sm">
        <h2 className="text-2xl font-black text-emerald-950">Intake submitted</h2>
        <p className="mt-3 text-emerald-900">
          Thanks for taking the time with this. I will review it before we talk so we can use our time well.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-10">
      <input
        type="text"
        name="confirm_email"
        className="hidden"
        tabIndex={-1}
        autoComplete="off"
        value={confirmEmail}
        onChange={(e) => setConfirmEmail(e.target.value)}
      />

      <section className="space-y-5">
        <div>
          <h2 className="text-2xl font-black text-slate-950">Contact</h2>
          <p className="mt-1 text-sm text-slate-600">The basics so I can match this intake to our conversation.</p>
        </div>
        <div className="grid gap-5 md:grid-cols-2">
          <TextInput label="Name" name="name" value={contact.name} onChange={handleContactChange} required />
          <TextInput label="Email" name="email" type="email" value={contact.email} onChange={handleContactChange} required />
          <TextInput label="Phone" name="phone" type="tel" value={contact.phone} onChange={handleContactChange} />
        </div>
      </section>

      {props.config.sections.map((section) => (
        <section key={section.id} className="space-y-5">
          <div>
            <h2 className="text-2xl font-black text-slate-950">{section.title}</h2>
            <p className="mt-1 text-sm text-slate-600">{section.description}</p>
          </div>
          {section.fields.map((field) => (
            <IntakeFieldControl
              key={field.id}
              field={field}
              value={answers[field.id] || ''}
              onChange={handleAnswerChange}
            />
          ))}
        </section>
      ))}

      <section className="rounded-lg border border-slate-200 bg-slate-50 p-6">
        <h2 className="text-2xl font-black text-slate-950">{props.config.pricing.title}</h2>
        <p className="mt-3 text-sm leading-6 text-slate-700">{props.config.pricing.description}</p>
        <label className="mt-5 block">
          <span className="block text-sm font-bold text-slate-800">{props.config.pricing.interestLabel}</span>
          <select
            value={pricingInterest}
            onChange={(e) => setPricingInterest(e.target.value)}
            required
            className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-950 shadow-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-200"
          >
            <option value="">Select one</option>
            {props.config.pricing.options.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="mt-5 flex gap-3 text-sm font-semibold text-slate-800">
          <input
            type="checkbox"
            checked={pricingAck}
            onChange={(e) => setPricingAck(e.target.checked)}
            required
            className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
          />
          <span>{props.config.pricing.acknowledgementLabel}</span>
        </label>
      </section>

      <label className="flex gap-3 text-sm font-semibold text-slate-800">
        <input
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          required
          className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
        />
        <span>
          I agree that {branding.appName} may store the health information I share in this form, and use it to assess and plan my training
          {branding.privacyUrl ? (
            <>
              , as described in the{' '}
              <a href={branding.privacyUrl} target="_blank" rel="noopener" className="text-blue-700 underline">Privacy Notice</a>.
            </>
          ) : '.'}
        </span>
      </label>

      {showTurnstile && (
        <div className="flex justify-start">
          <Turnstile
            siteKey={siteKey || '1x00000000000000000000AA'}
            onSuccess={setTurnstileToken}
            options={{ theme: 'light' }}
          />
        </div>
      )}

      {status === 'error' && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm font-semibold text-red-800">
          {errorMessage}
        </div>
      )}

      <button
        type="submit"
        disabled={status === 'loading' || (showTurnstile && !turnstileToken)}
        className="w-full rounded-lg bg-slate-950 px-6 py-4 text-base font-black text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 md:w-auto"
      >
        {status === 'loading' ? 'Submitting...' : 'Submit Intake'}
      </button>
    </form>
  );
}
