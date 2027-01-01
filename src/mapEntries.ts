import { fromJS } from './js/fromJS';
import { setOwn } from './utils/set-own';

export class MapEntries extends Array<[unknown, unknown]> {
  toJSON(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [k, v] of this) {
      // A key can be a Set or Date, and JSON.stringify() must not fail then
      const key =
        typeof k === 'string'
          ? k
          : fromJS(k, undefined, undefined, undefined, {
              allowsAnyObject: true,
            }).toCDN();
      setOwn(result, key, v);
    }
    return result;
  }
}
