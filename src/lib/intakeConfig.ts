export type IntakeFieldType = 'textarea' | 'text' | 'select';

export type IntakeFieldOption = {
  label: string;
  value: string;
};

export type IntakeField = {
  id: string;
  label: string;
  type: IntakeFieldType;
  required: boolean;
  placeholder?: string;
  maxLength?: number;
  options?: IntakeFieldOption[];
  summary?: boolean;
};

export type IntakeSection = {
  id: string;
  title: string;
  description: string;
  fields: IntakeField[];
};

export type IntakePricingOption = {
  label: string;
  value: string;
};

export type IntakeFormConfig = {
  version: number;
  intro: {
    eyebrow: string;
    title: string;
    description: string;
  };
  sections: IntakeSection[];
  pricing: {
    title: string;
    description: string;
    interestLabel: string;
    acknowledgementLabel: string;
    options: IntakePricingOption[];
  };
};

/**
 * The consent statement the intake checkbox shows (issue #383). A wording
 * change gets a new id; each stored submission keeps the id its prospect ticked.
 */
export const INTAKE_CONSENT_VERSION = '2026-11';

export const DEFAULT_INTAKE_FORM_CONFIG: IntakeFormConfig = {
  version: 1,
  intro: {
    eyebrow: 'Coaching Intake',
    title: 'Client Intake',
    description:
      'This gives me a clear starting picture before we talk: training history, injuries, goals, and what kind of coaching relationship would actually help.',
  },
  sections: [
    {
      id: 'exerciseHistory',
      title: 'Exercise History',
      description: 'A snapshot of what your body already knows.',
      fields: [
        {
          id: 'currentRoutine',
          label: 'What does your current exercise routine look like?',
          type: 'textarea',
          required: true,
          maxLength: 2500,
        },
        {
          id: 'trainingHistory',
          label: 'What kinds of training have you done in the past?',
          type: 'textarea',
          required: false,
          maxLength: 2500,
        },
        {
          id: 'equipmentAccess',
          label: 'What equipment and training spaces do you have access to?',
          type: 'textarea',
          required: false,
          placeholder: 'Gym, home setup, bands, dumbbells, machines, outdoor space, etc.',
          maxLength: 2500,
        },
        {
          id: 'schedule',
          label: 'What does your weekly availability usually look like?',
          type: 'textarea',
          required: true,
          maxLength: 2500,
        },
      ],
    },
    {
      id: 'injuryHistory',
      title: 'Injury And Health History',
      description: 'Enough context to start intelligently and avoid obvious problems.',
      fields: [
        {
          id: 'injuries',
          label: 'Tell me about past injuries, surgeries, or recurring issues.',
          type: 'textarea',
          required: true,
          maxLength: 2500,
          summary: true,
        },
        {
          id: 'painNow',
          label: 'Are you dealing with any pain, symptoms, or movement limitations right now?',
          type: 'textarea',
          required: false,
          maxLength: 2500,
        },
        {
          id: 'medicalRestrictions',
          label: 'Any medical restrictions or clinician guidance I should know about?',
          type: 'textarea',
          required: false,
          maxLength: 2500,
        },
      ],
    },
    {
      id: 'goalsMotivation',
      title: 'Goals And Motivation',
      description: 'What we are aiming at and why it matters.',
      fields: [
        {
          id: 'primaryGoal',
          label: 'What is your primary goal right now?',
          type: 'textarea',
          required: true,
          maxLength: 2500,
          summary: true,
        },
        {
          id: 'secondaryGoals',
          label: 'Any secondary goals?',
          type: 'textarea',
          required: false,
          maxLength: 2500,
        },
        {
          id: 'motivation',
          label: 'Why is this important to you now?',
          type: 'textarea',
          required: true,
          maxLength: 2500,
        },
        {
          id: 'obstacles',
          label: 'What usually gets in the way?',
          type: 'textarea',
          required: false,
          maxLength: 2500,
        },
      ],
    },
    {
      id: 'coachingFit',
      title: 'Coaching Fit',
      description: 'How I can be most useful to you.',
      fields: [
        {
          id: 'coachingStyle',
          label: 'What kind of coaching style helps you best?',
          type: 'textarea',
          required: false,
          placeholder: 'Direct, collaborative, lots of explanation, simple action steps, high accountability, etc.',
          maxLength: 2500,
        },
        {
          id: 'expectations',
          label: 'What are you hoping to get from working together?',
          type: 'textarea',
          required: true,
          maxLength: 2500,
          summary: true,
        },
      ],
    },
  ],
  pricing: {
    title: 'Pricing Structure',
    description:
      'Coaching is priced based on scope, support, and how much programming and communication you need. We will talk through the right fit together before anything starts.',
    interestLabel: 'Which option sounds closest to what you want?',
    acknowledgementLabel:
      'I understand that pricing depends on the level of coaching support and will be confirmed before we begin.',
    options: [
      { label: 'Monthly coaching', value: 'monthly-coaching' },
      { label: 'Program design with lighter check-ins', value: 'program-design' },
      { label: 'One-time consultation or assessment', value: 'consultation' },
      { label: 'Not sure yet', value: 'not-sure' },
    ],
  },
};

export function normalizeIntakeFormConfig(config: unknown): IntakeFormConfig {
  if (!config || typeof config !== 'object') return DEFAULT_INTAKE_FORM_CONFIG;

  const candidate = config as Partial<IntakeFormConfig>;
  if (!candidate.intro || !Array.isArray(candidate.sections) || !candidate.pricing) {
    return DEFAULT_INTAKE_FORM_CONFIG;
  }

  return {
    ...DEFAULT_INTAKE_FORM_CONFIG,
    ...candidate,
    intro: {
      ...DEFAULT_INTAKE_FORM_CONFIG.intro,
      ...candidate.intro,
    },
    sections: candidate.sections,
    pricing: {
      ...DEFAULT_INTAKE_FORM_CONFIG.pricing,
      ...candidate.pricing,
      options: Array.isArray(candidate.pricing.options)
        ? candidate.pricing.options
        : DEFAULT_INTAKE_FORM_CONFIG.pricing.options,
    },
  };
}

export function getIntakeFields(config: IntakeFormConfig) {
  return config.sections.flatMap((section) => section.fields);
}
