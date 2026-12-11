import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const text = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
// Comments before the first FROM form their own chunk: keep only the stages.
const [builder, runtime] = text.split(/\n(?=FROM )/).filter((stage) => stage.startsWith('FROM '));

describe('Dockerfile', () => {
  it('uses npm ci in both stages and never npm install', () => {
    expect(text).not.toMatch(/npm install/);
    expect(builder).toMatch(/RUN npm ci\n/);
    expect(runtime).toMatch(/RUN npm ci --omit=dev && npm cache clean --force/);
  });

  it('the runtime stage runs as the unprivileged node user, set before CMD', () => {
    expect(runtime).toMatch(/^USER node$/m);
    expect(runtime.indexOf('USER node')).toBeLessThan(runtime.indexOf('CMD'));
    expect(builder).not.toMatch(/^USER /m);
  });

  it('keeps the HEALTHCHECK', () => {
    expect(runtime).toMatch(/^HEALTHCHECK /m);
  });
});
