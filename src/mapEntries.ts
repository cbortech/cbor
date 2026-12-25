import { fromJS } from './js/fromJS';
import { setOwn } from './utils/set-own';

export class MapEntries extends Array<[unknown, unknown]> {
  toJSON(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [k, v] of this) {
      const key = typeof k === 'string' ? k : fromJS(k).toCDN();
      setOwn(result, key, v);
    }
    return result;
  }
}
