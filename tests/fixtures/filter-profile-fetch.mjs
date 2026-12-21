// Preloaded by scan-filter-profiles.test.mjs. It replaces fetch before
// scan.mjs loads, so the real Lever parser consumes deterministic local data
// without any network request.
import { writeFileSync } from 'fs';

const jobsByBoard = {
  'profile-a': [
    {
      text: 'Software Intern',
      hostedUrl: 'https://jobs.example.test/profile-a/intern',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'React TypeScript product work',
    },
    {
      text: 'Senior Engineer',
      hostedUrl: 'https://jobs.example.test/profile-a/senior',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'React platform work',
    },
    {
      text: 'Software Intern',
      hostedUrl: 'https://jobs.example.test/profile-a/london',
      categories: { location: 'London' },
      descriptionPlain: 'React TypeScript product work',
    },
    {
      text: 'Software Intern',
      hostedUrl: 'https://jobs.example.test/profile-a/intern',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'React TypeScript product work',
    },
    {
      text: 'Software Intern',
      hostedUrl: 'https://jobs.example.test/profile-a/intern-copy',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'React TypeScript product work',
    },
    {
      text: 'Software QA Intern',
      hostedUrl: 'https://jobs.example.test/profile-a/qa',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'Legacy COBOL testing',
    },
  ],
  'profile-b': [
    {
      text: 'Senior Engineer',
      hostedUrl: 'https://jobs.example.test/profile-b/senior',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'Modern platform engineering',
    },
    {
      text: 'Software Intern',
      hostedUrl: 'https://jobs.example.test/profile-b/intern',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'Modern platform engineering',
    },
    {
      text: 'Principal Engineer',
      hostedUrl: 'https://jobs.example.test/profile-b/principal',
      categories: { location: 'Cordoba' },
      descriptionPlain: 'Legacy COBOL maintenance',
    },
  ],
};

globalThis.fetch = async (input) => {
  if (process.env.FILTER_PROFILE_FETCH_MARKER) {
    writeFileSync(process.env.FILTER_PROFILE_FETCH_MARKER, 'fetch called\n', 'utf-8');
  }
  const url = new URL(String(input));
  const board = url.pathname.split('/').filter(Boolean).at(-1);
  const jobs = jobsByBoard[board];
  if (!jobs) return new Response('not found', { status: 404, statusText: 'Not Found' });
  return new Response(JSON.stringify(jobs), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
