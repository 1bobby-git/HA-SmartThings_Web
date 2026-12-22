const MAX_ENTRIES = 8_192;
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,95}$/u;
// UUIDs, serial numbers and MAC addresses contain long runs like these; the
// component, capability and attribute names of the SmartThings catalog do not.
const RAW_IDENTIFIER_PATTERN = /[0-9a-f]{8}-|[0-9a-f]{12}|[0-9]{6}/iu;
const DIGEST_ALIAS_PATTERN = /^(?:identifier|account|user)_[0-9a-f]{12}$/u;

/**
 * Remember identifier aliases that are pure HMACs of the bridge secret, so one
 * inventory apply does not hash the same component and capability names tens of
 * thousands of times. Only catalog-like names and digests are kept, in memory:
 * anything that could be a raw account, device or room ID is computed each time.
 */
export class IdentifierAliasMemo {
  readonly #values = new Map<string, string>();

  constructor(
    private readonly compute: (value: string) => string,
    private readonly maxEntries = MAX_ENTRIES
  ) {}

  get size(): number {
    return this.#values.size;
  }

  get(value: string): string {
    const known = this.#values.get(value);
    if (known !== undefined) return known;
    const alias = this.compute(value);
    if (!isCatalogName(value)) return alias;
    if (this.#values.size >= this.maxEntries) {
      const oldest = this.#values.keys().next().value;
      if (oldest !== undefined) this.#values.delete(oldest);
    }
    this.#values.set(value, alias);
    return alias;
  }
}

function isCatalogName(value: string): boolean {
  return DIGEST_ALIAS_PATTERN.test(value) ||
    (NAME_PATTERN.test(value) && !RAW_IDENTIFIER_PATTERN.test(value));
}
