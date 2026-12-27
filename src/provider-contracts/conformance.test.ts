import { describe, expect, it } from 'vitest';

import '../providers/index.js';
import './index.js';
import {
  assertProviderHostConformance,
  assertProviderHostContractShape,
  getProviderHostContract,
  listProviderHostContractNames,
  registerProviderHostContract,
  type ProviderHostContract,
} from './registry.js';

/** Deep clone that carries contract functions (transforms) by reference. */
function cloneContract<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => cloneContract(entry)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneContract(entry)])) as T;
  }
  return value;
}

describe('installed host provider contracts', () => {
  it('match their compatibility adapters', () => {
    for (const name of listProviderHostContractNames()) {
      assertProviderHostContractShape(name, getProviderHostContract(name)!);
    }
    expect(() => assertProviderHostConformance()).not.toThrow();
  });

  it('rejects watched files outside the declared volume or the group folder', () => {
    const claude = getProviderHostContract('claude')!;
    for (const [change, message] of [
      [{ volumeId: 'other' }, /watched\.volumeId/],
      [{ groupPaths: ['../elsewhere'] }, /watched\.groupPaths/],
    ] as const) {
      const contract = { ...claude, watched: { ...claude.watched!, ...change } };
      expect(() => assertProviderHostContractShape('claude', contract)).toThrow(message);
    }
  });

  it('rejects a declared provider whose required host adapter is missing', () => {
    const contract: ProviderHostContract = {
      ...cloneContract(getProviderHostContract('claude')!),
      legacyHostAdapter: 'required',
    };
    registerProviderHostContract('missing-startup-adapter', contract);

    expect(() => assertProviderHostConformance()).toThrow(
      "Provider 'missing-startup-adapter' host contract requires a legacy host adapter",
    );
  });
});
