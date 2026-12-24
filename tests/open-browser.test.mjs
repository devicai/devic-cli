import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserCommand } from '../dist/oauth.js';

const URL_WITH_PARAMS =
  'https://app.devic.ai/oauth/authorize?client_id=devic-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A5123%2Fcli-callback&response_type=code&code_challenge=abc&code_challenge_method=S256&state=xyz';

test('Windows opens the whole URL without going through cmd', () => {
  const { command, args } = browserCommand(URL_WITH_PARAMS, 'win32');
  assert.notEqual(command.toLowerCase(), 'cmd');
  assert.equal(command, 'rundll32');
  assert.deepEqual(args, ['url.dll,FileProtocolHandler', URL_WITH_PARAMS]);
});

test('macOS and Linux pass the URL as a single argument', () => {
  assert.deepEqual(browserCommand(URL_WITH_PARAMS, 'darwin'), { command: 'open', args: [URL_WITH_PARAMS] });
  assert.deepEqual(browserCommand(URL_WITH_PARAMS, 'linux'), { command: 'xdg-open', args: [URL_WITH_PARAMS] });
});
