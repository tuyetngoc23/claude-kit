// Run: node --test src/lib/leak-patterns.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  LONG_LINE,
  SECRETS,
  fileKind,
  isStandIn,
  loginPattern,
  looksReal,
  personalKinds,
  secretKinds,
  wordPattern,
} from './leak-patterns.mjs';

// Every sample is put together at run time: the repository's own check reads this file too.
const join = (...parts) => parts.join('');
const SAMPLES = {
  'private key': join('-----BEGIN RSA', ' PRIVATE KEY-----'),
  'AWS access key': join('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
  'GitHub token': join('gh', 'p_', 'a1B2'.repeat(9)),
  'GitLab token': join('gl', 'pat-', 'aB3x'.repeat(6)),
  'Slack token': join('xo', 'xb-', '1234567890-abcdefghij'),
  'Slack webhook': join('https://hooks.', 'slack.com/services/T0001/B0001/', 'a1'.repeat(12)),
  'Google API key': join('AI', 'za', 'a'.repeat(35)),
  'Google OAuth client secret': join('GOC', 'SPX-', 'a1'.repeat(12)),
  'Anthropic API key': join('sk-', 'ant-', 'a1'.repeat(12)),
  'OpenAI API key': join('sk-', 'proj-', 'a1'.repeat(12)),
  'Stripe key': join('sk_', 'live_', 'a1'.repeat(12)),
  'npm token': join('np', 'm_', 'a'.repeat(36)),
  'SendGrid key': join('S', 'G.', 'a'.repeat(22), '.', 'b'.repeat(43)),
  'Hugging Face token': join('h', 'f_', 'a'.repeat(34)),
  'PyPI token': join('pyp', 'i-AgE', 'a'.repeat(50)),
  'Azure storage key': join('Account', 'Key=', 'a'.repeat(64), '=='),
  'JSON web token': join(
    'ey',
    'J',
    'a'.repeat(10),
    '.ey',
    'J',
    'b'.repeat(10),
    '.',
    'c'.repeat(10),
  ),
  'AWS secret key': join('aws_secret_access_key = "', 'aB3/'.repeat(10), '"'),
  'npm registry token': join('//registry.npmjs.org/:_auth', 'Token=', 'abc123def456'),
  'password in a URL': join('postgres://admin:', 'hunter2', '@db.internal:5432/app'),
  'authorization header': join('Authorization: Bearer ', 'abcdefghijklmnop1234'),
  'assigned secret': join('const password = "', 'Abc@12345', '";'),
};
const kinds = (line, file) => secretKinds(line, line.toLowerCase(), file);
const address = (local, domain) => [local, domain].join('@');
const home = (...parts) => ['', ['ho', 'me'].join(''), ...parts].join('/');

describe('secrets', () => {
  test('every kind in the table has a sample that is found, alone and inside code', () => {
    for (const { kind } of SECRETS) assert.ok(Object.hasOwn(SAMPLES, kind), `no sample: ${kind}`);
    for (const [kind, sample] of Object.entries(SAMPLES)) {
      assert.deepEqual(kinds(sample), [kind], sample);
      assert.ok(kinds(`  const value = '${sample}'; // note`).includes(kind), kind);
    }
  });

  test('text that only looks alike is left alone', () => {
    const clean = [
      'export const key = lookup(name);',
      'const skipped = "sk-button";',
      'the token expires after an hour',
      'password: "Password"',
      'const passwordHint = "Use8chars!x1y";',
      'const tokenUrl = "https://login.example.com/v1/t0ken";',
      'const token = "${TOKEN_FROM_ENV}";',
      'const secret = "changeme123";',
      'const password = "xxxxxxxxxxxx";',
      'const apiKey = process.env.API_KEY;',
      'privateKey: "keys/server1.pem"',
      join('https://user:password', '@host.example.com/path'),
      join('postgres://postgres:', 'postgres', '@localhost:5432/app'),
      join('key = "', 'AKIA', 'IOSFODNN7', 'EXAMPLE', '"'),
      'http://localhost:8080/@scope/package',
      join('_auth', 'Token=${NPM_TOKEN}'),
      '-----BEGIN CERTIFICATE-----',
      'eyJhbGciOi is how such a token starts',
    ];
    for (const line of clean) assert.deepEqual(kinds(line, 'src/a.ts'), [], line);
  });

  test('a value without quotes counts in a settings file only', () => {
    const line = join('DB_PASSWORD=', 's3cretValue99');
    assert.deepEqual(kinds(line, '.env.local'), ['assigned secret']);
    assert.deepEqual(kinds(line, 'deploy/app.yaml'), ['assigned secret']);
    assert.deepEqual(kinds(line, 'src/a.ts'), []);
    assert.deepEqual(kinds('DB_PASSWORD=${DB_PASSWORD}', '.env.local'), []);
    assert.deepEqual(kinds('secret: my-app-secret', 'deploy/app.yaml'), []);
  });

  test('a long line is tried for the shapes with a fixed start only', () => {
    const filler = 'a = 1; '.repeat(Math.ceil(LONG_LINE / 7) + 1);
    assert.deepEqual(kinds(`${filler}${SAMPLES['GitHub token']}`), ['GitHub token']);
    assert.deepEqual(kinds(`${filler}${SAMPLES['assigned secret']}`), []);
  });

  test('a real value is long, mixed and no stand-in', () => {
    for (const value of ['Abc@12345', 'a8f3k2m9x7q1', 'Zx9!Qw7#Lm2$'])
      assert.equal(looksReal(value), true, value);
    for (const value of [
      'short1!',
      'Password',
      'aaaaaaaa1',
      '${VALUE}',
      '<your-token>',
      'changeme1234',
      'test1234abcd',
      './keys/a1.pem',
      'https://a.example.com/b1',
      'abababab12',
    ])
      assert.equal(looksReal(value), false, value);
    assert.equal(isStandIn('$TOKEN'), true);
    assert.equal(isStandIn('hunter2'), false);
  });
});

describe('files', () => {
  test('a file is told by its name where it usually holds secrets', () => {
    const named = {
      '.env': 'env file',
      '.env.production': 'env file',
      'config/.env.local': 'env file',
      'keys/server.pem': 'key or certificate store',
      'release.keystore': 'key or certificate store',
      '.ssh/id_ed25519': 'SSH private key',
      '.netrc': 'credentials file',
      'deploy/secrets.yaml': 'credentials file',
      'infra/terraform.tfstate': 'Terraform state or variables',
      kubeconfig: 'cluster credentials',
    };
    for (const [file, kind] of Object.entries(named)) assert.equal(fileKind(file), kind, file);
    for (const file of ['.env.example', '.env.sample', 'src/environment.ts', 'README.md', 'a.pub'])
      assert.equal(fileKind(file), null, file);
  });
});

describe('personal data', () => {
  const found = (line, options) => personalKinds(line, line.toLowerCase(), options);

  test('an address of a person is found, one of nobody is not', () => {
    assert.deepEqual(found(`contact: ${address('jane.doe', 'corp-mail.org')}`), ['e-mail address']);
    const nobody = [
      'user@example.com',
      '12345+octo@users.noreply.github.com',
      address('noreply', 'anything.org'),
      `${address('git', 'host.org')}:team/app.git`,
      address('icon', '2x.png'),
      address('pkg', '1.2.3-rc.next'),
      '@Component({ selector: "x" })',
      'lodash@4.17.21',
    ];
    for (const line of nobody) assert.deepEqual(found(line), [], line);
  });

  test('a long name before the @ is still an address; a generated line is not searched', () => {
    const long = address('x'.repeat(200), 'corp-mail.org');
    assert.deepEqual(found(`to: ${long}`), ['e-mail address']);
    const filler = 'a = 1; '.repeat(Math.ceil(LONG_LINE / 7) + 1);
    const person = address('jane.doe', 'corp-mail.org');
    assert.deepEqual(found(`${filler}${person} ${home('jane', 'app', '')}`), []);
    const words = wordPattern(['Acme Corp']);
    assert.deepEqual(found(`${filler}acme corp`, { words }), [
      'private word (policy.privateWords)',
    ]);
  });

  test('a home directory names its owner; a route and a common name do not', () => {
    assert.deepEqual(found(`cwd: ${home('alice', 'project', 'x')}`), ['home directory path']);
    assert.deepEqual(found(['C:', 'Users', 'alice', 'project'].join('\\')), [
      'home directory path',
    ]);
    for (const line of [
      `path: '${home('dashboard')}'`,
      `import x from 'src/app${home('home.component')}';`,
      home('user', 'project'),
      home('runner', 'work', 'a'),
    ])
      assert.deepEqual(found(line), [], line);
  });

  test('the login name of this machine and the words the user listed are whole words', () => {
    const login = loginPattern('alicew');
    assert.deepEqual(found('made by alicew on monday', { login }), ['login name of this machine']);
    assert.deepEqual(found('malicewood', { login }), []);
    assert.equal(loginPattern('user'), null);
    assert.equal(loginPattern('abc'), null);
    assert.equal(loginPattern(null), null);
    const words = wordPattern(['Acme', 'ab', ' ']);
    assert.deepEqual(found('host: acme-internal', { words }), [
      'private word (policy.privateWords)',
    ]);
    assert.deepEqual(found('acmeology', { words }), []);
    assert.equal(wordPattern(['ab', '']), null);
    assert.deepEqual(found('a+b (c)', { words: wordPattern(['a+b (c)']) }).length, 1);
  });
});
