import { afterEach, describe, expect, it, vi } from 'vitest';
import { COPY } from '@campus-ai/shared';
import {
  deployedBrand,
  BRAND_STORAGE_KEY,
  DEFAULT_BRAND_CONFIG,
  isBrandCustomized,
  isSafeBrandAssetUrl,
  loadBrandConfig,
  resetBrandConfig,
  resolveBrandTitle,
  sanitizeBrandConfig,
  saveBrandConfig,
} from './brand.js';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
}

describe('restorable brand configuration', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps default brand behavior unchanged when not customized', () => {
    expect(isBrandCustomized({ ...DEFAULT_BRAND_CONFIG })).toBe(false);
    expect(resolveBrandTitle({ ...DEFAULT_BRAND_CONFIG })).toBe(COPY.brand.documentTitle);
    expect(resolveBrandTitle({ ...DEFAULT_BRAND_CONFIG }, { ops: true, path: '/ops' })).toBe(
      COPY.ops.title,
    );
    expect(resolveBrandTitle({ ...DEFAULT_BRAND_CONFIG }, { ops: true, path: '/ops/login' })).toBe(
      COPY.ops.login,
    );
  });

  it('validates asset URLs and blocks unsafe schemes or CSS injection', () => {
    expect(isSafeBrandAssetUrl('')).toBe(true);
    expect(isSafeBrandAssetUrl('https://school.example.edu/logo.png')).toBe(true);
    expect(isSafeBrandAssetUrl('/assets/custom.webp')).toBe(true);
    expect(isSafeBrandAssetUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);

    expect(isSafeBrandAssetUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeBrandAssetUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);
    expect(isSafeBrandAssetUrl('//evil.example/logo.png')).toBe(false);
    expect(isSafeBrandAssetUrl('https://school.example/a.png")')).toBe(false);
  });

  it('saves, loads and cleanly restores default brand config', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(loadBrandConfig()).toEqual(DEFAULT_BRAND_CONFIG);

    const saved = saveBrandConfig({
      schoolName: '  Demo Academy  ',
      productName: '  Studio Lab  ',
      logoUrl: 'https://school.example/logo.png',
      backgroundUrl: '/bg/campus.jpg',
      themeMode: 'dark',
      accentPreset: 'cobalt',
    });
    expect(isBrandCustomized(saved)).toBe(true);
    expect(saved).toEqual({
      schoolName: 'Demo Academy',
      productName: 'Studio Lab',
      logoUrl: 'https://school.example/logo.png',
      backgroundUrl: '/bg/campus.jpg',
      themeMode: 'dark',
      accentPreset: 'cobalt',
    });
    expect(storage.getItem(BRAND_STORAGE_KEY)).toBeTruthy();
    expect(loadBrandConfig()).toEqual(saved);
    expect(resolveBrandTitle(saved)).toBe('Studio Lab · Demo Academy');

    const restored = resetBrandConfig();
    expect(restored).toEqual(DEFAULT_BRAND_CONFIG);
    expect(storage.getItem(BRAND_STORAGE_KEY)).toBeNull();
    expect(loadBrandConfig()).toEqual(DEFAULT_BRAND_CONFIG);
  });

  it('sanitizes malformed stored payloads back to safe defaults', () => {
    expect(
      sanitizeBrandConfig({
        schoolName: 123,
        logoUrl: 'javascript:evil()',
        backgroundUrl: 'data:text/html;base64,AA==',
        themeMode: 'neon',
        accentPreset: 'unknown',
      }),
    ).toEqual(DEFAULT_BRAND_CONFIG);
  });
});

it('loads a school and department without a tenant picker and filters an invalid background', () => {
  expect(
    deployedBrand({
      VITE_CAS_SCHOOL_NAME: 'Test campus',
      VITE_CAS_COLLEGE_NAME: 'Design',
      VITE_CAS_PRODUCT_NAME: 'Studio',
      VITE_CAS_BACKGROUND: 'javascript:bad',
      VITE_CAS_LOGO: '/a.png',
      VITE_CAS_THEME: 'dark',
    }),
  ).toMatchObject({
    schoolName: 'Test campus · Design',
    productName: 'Studio',
    backgroundUrl: '',
    logoUrl: '/a.png',
    themeMode: 'dark',
  });
});
