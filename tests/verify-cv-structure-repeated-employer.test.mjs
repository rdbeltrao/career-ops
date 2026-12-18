// tests/verify-cv-structure-repeated-employer.test.mjs — verify-cv-structure
// pairs each stint at a repeated employer with its own cv.md heading.
//
// A cv.md for someone who went back to an earlier employer has two headings
// with one name. Every payload entry for that employer was compared with the
// FIRST of them, so a payload in cv.md's own order was flagged as reordered,
// a payload that moved the older stint up passed, and the older stint's
// descriptor was looked for on the newer stint's entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyStructure } from '../verify-cv-structure.mjs';

const CV = [
  '# Jane Doe',
  '',
  '## Experience',
  '',
  '### Acme — Remote · Series B fintech',
  '**Staff Engineer**',
  'Jan 2022 – Present',
  '- Led the platform team.',
  '',
  '### Globex — Berlin',
  '**Senior Engineer**',
  'Jan 2019 – Jan 2022',
  '- Built the data pipelines.',
  '',
  '### Acme — Remote · Seed stage',
  '**Engineer**',
  'Jan 2015 – Jan 2019',
  '- Shipped the first billing system.',
  '',
].join('\n');

const NEW_ACME = { company: 'Acme', location: 'Remote · Series B fintech', role: 'Staff Engineer', dates: 'Jan 2022 – Present' };
const GLOBEX = { company: 'Globex', location: 'Berlin', role: 'Senior Engineer', dates: 'Jan 2019 – Jan 2022' };
const OLD_ACME = { company: 'Acme', location: 'Remote · Seed stage', role: 'Engineer', dates: 'Jan 2015 – Jan 2019' };

test('a payload in cv.md order passes when one employer appears twice', () => {
  const result = verifyStructure({ experience: [NEW_ACME, GLOBEX, OLD_ACME] }, CV);
  assert.deepEqual(result.orderViolations, []);
  assert.deepEqual(result.descriptorViolations, []);
  assert.equal(result.verdict, 'pass');
});

test('the older stint moved above another employer is flagged', () => {
  const result = verifyStructure({ experience: [NEW_ACME, OLD_ACME, GLOBEX] }, CV);
  assert.equal(result.verdict, 'warn');
  assert.deepEqual(result.orderViolations, [
    '"Acme (Jan 2015 – Jan 2019)" is rendered before "Globex", but cv.md has them in the opposite order',
  ]);
});

test('each stint keeps its own descriptor', () => {
  const dropped = { ...OLD_ACME, location: 'Remote' };
  const result = verifyStructure({ experience: [NEW_ACME, GLOBEX, dropped] }, CV);
  assert.deepEqual(result.descriptorViolations, [
    '"Acme" is missing its cv.md descriptor "Seed stage" (payload location: "Remote")',
  ]);
});

test('payload dates written with other dashes or spacing still pick the heading', () => {
  const experience = [{ ...OLD_ACME, dates: '2015-2019' }, GLOBEX, { ...NEW_ACME, dates: '2022 - Present' }];
  const result = verifyStructure({ experience }, CV);
  assert.deepEqual(result.orderViolations, [
    '"Acme (2015-2019)" is rendered before "Globex", but cv.md has them in the opposite order',
    '"Acme (2015-2019)" is rendered before "Acme (2022 - Present)", but cv.md has them in the opposite order',
    '"Globex" is rendered before "Acme (2022 - Present)", but cv.md has them in the opposite order',
  ]);
});

test('without dates that match cv.md, stints pair with the headings in order', () => {
  const undated = (entry) => ({ ...entry, dates: 'see cv.md' });
  // Text that is not a month-level date also warns on its own (dateViolations),
  // so the pairing is read from the order check.
  assert.deepEqual(verifyStructure({ experience: [NEW_ACME, GLOBEX, OLD_ACME].map(undated) }, CV).orderViolations, []);
  assert.notDeepEqual(verifyStructure({ experience: [NEW_ACME, OLD_ACME, GLOBEX].map(undated) }, CV).orderViolations, []);
});

test('a payload that dates its stints with period instead of dates pairs the same way', () => {
  // build-cv-html.mjs renders `dates || period`.
  const period = ({ dates, ...entry }) => ({ ...entry, period: dates });
  assert.equal(verifyStructure({ experience: [NEW_ACME, GLOBEX, OLD_ACME].map(period) }, CV).verdict, 'pass');
  assert.deepEqual(verifyStructure({ experience: [OLD_ACME, GLOBEX, NEW_ACME].map(period) }, CV).orderViolations, [
    '"Acme (Jan 2015 – Jan 2019)" is rendered before "Globex", but cv.md has them in the opposite order',
    '"Acme (Jan 2015 – Jan 2019)" is rendered before "Acme (Jan 2022 – Present)", but cv.md has them in the opposite order',
    '"Globex" is rendered before "Acme (Jan 2022 – Present)", but cv.md has them in the opposite order',
  ]);
});

test('an expanded company name pairs each stint with its own heading', () => {
  const corp = (entry) => ({ ...entry, company: 'Acme Corp' });
  const faithful = verifyStructure({ experience: [corp(NEW_ACME), GLOBEX, corp(OLD_ACME)] }, CV);
  assert.deepEqual(faithful.orderViolations, []);
  assert.equal(faithful.verdict, 'pass');
  const dropped = { ...corp(OLD_ACME), location: 'Remote' };
  assert.deepEqual(verifyStructure({ experience: [corp(NEW_ACME), GLOBEX, dropped] }, CV).descriptorViolations, [
    '"Acme" is missing its cv.md descriptor "Seed stage" (payload location: "Remote")',
  ]);
});

test('a stint whose dates match no heading leaves the heading another stint\'s dates name', () => {
  const experience = [{ ...OLD_ACME, dates: '2015-19' }, NEW_ACME, GLOBEX];
  assert.deepEqual(verifyStructure({ experience }, CV).orderViolations, [
    '"Acme (2015-19)" is rendered before "Acme (Jan 2022 – Present)", but cv.md has them in the opposite order',
    '"Acme (2015-19)" is rendered before "Globex", but cv.md has them in the opposite order',
  ]);
});

test('two dated roles under the newer heading both pair with it, not with the older one', () => {
  const cv = [
    '## Experience',
    '',
    '### Acme — Remote · Series B fintech',
    '**Staff Engineer**',
    'Jan 2022 – Present',
    '**Engineer**',
    'Jan 2020 – Jan 2022',
    '',
    '### Globex — Berlin',
    '**Senior Engineer**',
    'Jan 2017 – Jan 2020',
    '',
    '### Acme — Remote · Seed stage',
    '**Intern**',
    'Jan 2015 – Jan 2017',
    '',
  ].join('\n');
  const staff = { company: 'Acme', location: 'Remote · Series B fintech', role: 'Staff Engineer', dates: 'Jan 2022 – Present' };
  const engineer = { company: 'Acme', location: 'Remote · Series B fintech', role: 'Engineer', dates: 'Jan 2020 – Jan 2022' };
  const globex = { company: 'Globex', location: 'Berlin', role: 'Senior Engineer', dates: 'Jan 2017 – Jan 2020' };
  const intern = { company: 'Acme', location: 'Remote · Seed stage', role: 'Intern', dates: 'Jan 2015 – Jan 2017' };
  const result = verifyStructure({ experience: [staff, engineer, globex, intern] }, cv);
  assert.deepEqual(result.orderViolations, []);
  assert.equal(result.verdict, 'pass');
});

test('control: several roles under one heading still pass, and a swap across employers is still flagged', () => {
  const cv = [
    '## Experience',
    '',
    '### Acme — Remote',
    '**Staff Engineer**',
    'Jan 2022 – Present',
    '**Engineer**',
    'Jan 2019 – Jan 2022',
    '',
    '### Globex — Berlin',
    '**Analyst**',
    'Jan 2016 – Jan 2019',
    '',
  ].join('\n');
  const staff = { company: 'Acme', location: 'Remote', role: 'Staff Engineer', dates: 'Jan 2022 – Present' };
  const engineer = { company: 'Acme', location: 'Remote', role: 'Engineer', dates: 'Jan 2019 – Jan 2022' };
  const analyst = { company: 'Globex', location: 'Berlin', role: 'Analyst', dates: 'Jan 2016 – Jan 2019' };
  assert.equal(verifyStructure({ experience: [staff, engineer, analyst] }, cv).verdict, 'pass');
  assert.deepEqual(verifyStructure({ experience: [analyst, staff, engineer] }, cv).orderViolations, [
    '"Globex" is rendered before "Acme", but cv.md has them in the opposite order',
    '"Globex" is rendered before "Acme", but cv.md has them in the opposite order',
  ]);
});
