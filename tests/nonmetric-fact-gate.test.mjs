import { pass, fail } from './helpers.mjs';
import { factClaims, urlClaims, verifyFacts } from '../verify-cv-facts.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

console.log('\nNon-metric fact gate');

const tmp = mkdtempSync(join(tmpdir(), 'career-ops-nonmetric-facts-'));
try {
  const source = join(tmp, 'cv.md');
  const config = join(tmp, 'cv-facts.json');
  writeFileSync(source, 'Senior Platform Engineer at Acme Labs. Built using React and Docker. Cut spend to $120k and closed a €90,000 deal.');
  writeFileSync(config, JSON.stringify({ allow_metrics: [], allow_facts: [], forbidden_phrases: [] }));

  const claims = factClaims('I worked at Acme Labs as a Senior Platform Engineer, using React and Docker.');
  if (claims.some(claim => claim.kind === 'employer' && claim.value === 'acme labs')
      && claims.some(claim => claim.kind === 'title' && claim.value === 'senior platform engineer')
      && claims.some(claim => claim.kind === 'tool' && claim.value === 'react')) {
    pass('extracts employer, title, and tool claims');
  } else {
    fail(`claim extraction incomplete: ${JSON.stringify(claims)}`);
  }

  const supported = verifyFacts('I worked at Acme Labs as a Senior Platform Engineer, using React and Docker.', {
    sourcePaths: [source], configPath: config,
  });
  if (supported.verdict === 'pass' && supported.unsupportedFacts.length === 0) {
    pass('source-backed non-metric facts pass');
  } else {
    fail(`source-backed non-metric facts blocked: ${JSON.stringify(supported)}`);
  }

  const supportedCurrency = verifyFacts('Cut spend to $120k and closed a €90,000 deal.', {
    sourcePaths: [source], configPath: config,
  });
  if (supportedCurrency.verdict === 'pass' && supportedCurrency.invented.length === 0) {
    pass('source-backed currency metrics pass');
  } else {
    fail(`source-backed currency metrics were blocked: ${JSON.stringify(supportedCurrency)}`);
  }

  const unsupportedCurrency = verifyFacts('Generated $5M and saved £2.5M.', {
    sourcePaths: [source], configPath: config,
  });
  if (unsupportedCurrency.verdict === 'block'
      && unsupportedCurrency.invented.includes('$5m')
      && unsupportedCurrency.invented.includes('£2.5m')) {
    pass('unsupported currency metrics block');
  } else {
    fail(`unsupported currency metrics bypassed the fact gate: ${JSON.stringify(unsupportedCurrency)}`);
  }

  const unsupported = verifyFacts('I worked at Invented Labs as a Principal Platform Engineer, using React and Terraform.', {
    sourcePaths: [source], configPath: config,
  });
  if (unsupported.verdict === 'block'
      && unsupported.unsupportedFacts.some(claim => claim.value === 'invented labs')
      && unsupported.unsupportedFacts.some(claim => claim.value === 'principal platform engineer')
      && unsupported.unsupportedFacts.some(claim => claim.value === 'terraform')) {
    pass('unsupported employer, title, and tool claims block');
  } else {
    fail(`unsupported non-metric facts were not blocked: ${JSON.stringify(unsupported)}`);
  }

  const lowercaseUnknownTool = verifyFacts('built using react with kubernetes and google cloud.', {
    sourcePaths: [source], configPath: config,
  });
  if (lowercaseUnknownTool.verdict === 'block'
      && lowercaseUnknownTool.unsupportedFacts.some(claim => claim.value === 'kubernetes')
      && lowercaseUnknownTool.unsupportedFacts.some(claim => claim.value === 'google cloud')) {
    pass('explicit lowercase tool claims fail closed without a whitelist entry');
  } else {
    fail(`lowercase tool claims bypassed the fact gate: ${JSON.stringify(lowercaseUnknownTool)}`);
  }

  const trailingProse = factClaims('I built this using React and Docker for containerized deployments.');
  if (trailingProse.some(claim => claim.kind === 'tool' && claim.value === 'react')
      && trailingProse.some(claim => claim.kind === 'tool' && claim.value === 'docker')
      && !trailingProse.some(claim => claim.value.includes('containerized deployments'))) {
    pass('tool claims stop before trailing prepositional prose');
  } else {
    fail(`tool claim over-captured trailing prose: ${JSON.stringify(trailingProse)}`);
  }

  const connectorTools = factClaims('I built this using React with Redux in Dify.');
  if (connectorTools.some(claim => claim.kind === 'tool' && claim.value === 'react')
      && connectorTools.some(claim => claim.kind === 'tool' && claim.value === 'redux')
      && connectorTools.some(claim => claim.kind === 'tool' && claim.value === 'dify')) {
    pass('tool claims split across with/in connectors');
  } else {
    fail(`connector-separated tool claims were not extracted: ${JSON.stringify(connectorTools)}`);
  }

  const proseTools = factClaims('I worked with the team in London.');
  const contextualTool = factClaims('I built using React in production.');
  if (contextualTool.some(claim => claim.value === 'react')
      && proseTools.length === 0) {
    pass('tool extraction filters ordinary prose around technology names');
  } else {
    fail(`ordinary prose was extracted as a tool: ${JSON.stringify({ proseTools, contextualTool })}`);
  }

  const proseTitle = factClaims('The company was recognized as a Top Employer.');
  if (!proseTitle.some(claim => claim.kind === 'title')) {
    pass('ordinary as prose is not treated as a title claim');
  } else {
    fail(`ordinary prose produced a false title claim: ${JSON.stringify(proseTitle)}`);
  }

  const boundary = verifyFacts('I am using Go and Google Cloud.', {
    sourcePaths: [source], configPath: config,
  });
  if (boundary.unsupportedFacts.some(claim => claim.kind === 'tool' && claim.value === 'go')) {
    pass('fact matching does not accept embedded substrings');
  } else {
    fail(`fact matching accepted an embedded substring: ${JSON.stringify(boundary)}`);
  }

  const urlSource = join(tmp, 'profile-links.md');
  const verifyUrl = (sourceText, targetUrl) => {
    writeFileSync(urlSource, sourceText, 'utf-8');
    return verifyFacts(`<a href="${targetUrl}">Profile</a>`, {
      sourcePaths: [urlSource], configPath: config,
    });
  };

  const bareLinkedin = verifyUrl('**LinkedIn:** linkedin.com/in/usuario', 'https://linkedin.com/in/usuario');
  if (bareLinkedin.verdict === 'pass' && bareLinkedin.unsupportedUrls.length === 0) {
    pass('scheme-less LinkedIn profile authorizes its HTTPS rendering');
  } else {
    fail(`scheme-less LinkedIn profile was blocked: ${JSON.stringify(bareLinkedin)}`);
  }

  const inlineCommentLinkedin = verifyUrl(
    'linkedin: "linkedin.com/in/usuario?trk=profile" # primary profile',
    'https://linkedin.com/in/usuario?trk=profile',
  );
  if (inlineCommentLinkedin.verdict === 'pass' && inlineCommentLinkedin.unsupportedUrls.length === 0) {
    pass('quoted YAML profile URL with an inline comment authorizes its HTTPS rendering');
  } else {
    fail(`quoted YAML profile URL with an inline comment was blocked: ${JSON.stringify(inlineCommentLinkedin)}`);
  }

  const identicalQuery = verifyUrl(
    'LinkedIn: linkedin.com/in/usuario?trk=profile',
    'https://linkedin.com/in/usuario?trk=profile',
  );
  if (identicalQuery.verdict === 'pass' && identicalQuery.unsupportedUrls.length === 0) {
    pass('an identical query is preserved when a scheme-less URL becomes HTTPS');
  } else {
    fail(`identical source and target queries did not match: ${JSON.stringify(identicalQuery)}`);
  }

  const wwwLinkedin = verifyUrl('linkedin: "www.linkedin.com/in/usuario"', 'https://www.linkedin.com/in/usuario');
  if (wwwLinkedin.verdict === 'pass' && wwwLinkedin.unsupportedUrls.length === 0) {
    pass('www LinkedIn profile authorizes its HTTPS rendering');
  } else {
    fail(`www LinkedIn profile was blocked: ${JSON.stringify(wwwLinkedin)}`);
  }

  const explicitHttps = verifyUrl('portfolio_url: "https://example.com/profile"', 'https://example.com/profile');
  if (explicitHttps.verdict === 'pass' && explicitHttps.unsupportedUrls.length === 0) {
    pass('explicit HTTPS source URL remains authorized');
  } else {
    fail(`explicit HTTPS source URL was blocked: ${JSON.stringify(explicitHttps)}`);
  }

  const falseDomains = [
    ['foo.js', 'https://foo.js'],
    ['foo.js/path', 'https://foo.js/path'],
    ['cv.md', 'https://cv.md'],
    ['cv.md/section', 'https://cv.md/section'],
    ['1.0.0.0', 'https://1.0.0.0'],
    ['2.3.4', 'https://2.3.4'],
  ];
  for (const [sourceValue, targetUrl] of falseDomains) {
    const result = verifyUrl(`portfolio_url: "${sourceValue}"`, targetUrl);
    if (result.verdict === 'block' && result.unsupportedUrls.length === 1) {
      pass(`${sourceValue} is not accepted as a scheme-less authorized URL`);
    } else {
      fail(`${sourceValue} became an authorized URL: ${JSON.stringify(result)}`);
    }
  }
  if ([...urlClaims('foo.js/path cv.md/section Version 1.0.0.0 and 2.3.4')].length === 0) {
    pass('dotted file paths and numeric versions remain outside general URL extraction');
  } else {
    fail('general URL extraction accepted dotted file paths or numeric versions');
  }

  const differentLinkedin = verifyUrl('LinkedIn: linkedin.com/in/usuario', 'https://linkedin.com/in/otra-persona');
  if (differentLinkedin.verdict === 'block'
      && differentLinkedin.unsupportedUrls.includes('https://linkedin.com/in/otra-persona')) {
    pass('a genuinely different profile URL remains blocked');
  } else {
    fail(`different profile URL was authorized: ${JSON.stringify(differentLinkedin)}`);
  }

  const differentHostname = verifyUrl(
    'LinkedIn: linkedin.com/in/usuario',
    'https://www.linkedin.com/in/usuario',
  );
  if (differentHostname.verdict === 'block'
      && differentHostname.unsupportedUrls.includes('https://www.linkedin.com/in/usuario')) {
    pass('a different hostname remains blocked');
  } else {
    fail(`different hostname was authorized: ${JSON.stringify(differentHostname)}`);
  }

  const differentQuery = verifyUrl(
    'LinkedIn: linkedin.com/in/usuario?trk=profile',
    'https://linkedin.com/in/usuario?trk=other',
  );
  if (differentQuery.verdict === 'block'
      && differentQuery.unsupportedUrls.includes('https://linkedin.com/in/usuario?trk=other')) {
    pass('a different query remains blocked');
  } else {
    fail(`different query was authorized: ${JSON.stringify(differentQuery)}`);
  }

  const bareDoesNotAuthorizeHttp = verifyUrl('LinkedIn: linkedin.com/in/usuario', 'http://linkedin.com/in/usuario');
  const httpDoesNotAuthorizeHttps = verifyUrl('LinkedIn: http://linkedin.com/in/usuario', 'https://linkedin.com/in/usuario');
  if (bareDoesNotAuthorizeHttp.verdict === 'block' && httpDoesNotAuthorizeHttps.verdict === 'block') {
    pass('HTTP and HTTPS are not treated as automatically equivalent');
  } else {
    fail(`HTTP/HTTPS distinction was relaxed: ${JSON.stringify({ bareDoesNotAuthorizeHttp, httpDoesNotAuthorizeHttps })}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
