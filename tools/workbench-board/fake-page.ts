/**
 * A stand-in for the browser's page, for the tests of `plant-taps.js`: the few
 * parts of the DOM that script uses. What a real browser does with them is
 * checked by hand.
 */
type Listener = () => unknown;

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

export class Element {
  attributes = new Map<string, string>();
  children: (Element | string)[] = [];
  parent: Element | null = null;
  style: Record<string, string> = {};
  #clicked: Listener[] = [];

  constructor(readonly tag: string) {}

  /** `dataset.foldedThrough` is the attribute `data-folded-through`. */
  dataset = new Proxy({} as Record<string, string | undefined>, {
    get: (_, name) => this.attributes.get(`data-${kebab(String(name))}`),
    set: (_, name, value) => !!this.attributes.set(`data-${kebab(String(name))}`, String(value)),
    deleteProperty: (_, name) => {
      this.attributes.delete(`data-${kebab(String(name))}`);
      return true;
    },
  });

  get textContent(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('');
  }

  set textContent(text: string) {
    this.replaceChildren(text);
  }

  getAttribute = (name: string) => this.attributes.get(name) ?? null;
  setAttribute = (name: string, value: string) => void this.attributes.set(name, value);
  removeAttribute = (name: string) => void this.attributes.delete(name);
  addEventListener = (_click: string, listener: Listener) => void this.#clicked.push(listener);

  /** Runs the click listeners to their end. */
  click = () => Promise.all(this.#clicked.map((listener) => listener()));

  append(...added: (Element | string)[]): void {
    this.#insert(this.children.length, added);
  }

  after(...added: Element[]): void {
    this.parent!.#insert(this.parent!.children.indexOf(this) + 1, added);
  }

  replaceChildren(...added: (Element | string)[]): void {
    this.children = [];
    this.append(...added);
  }

  remove(): void {
    this.parent!.children = this.parent!.children.filter((child) => child !== this);
  }

  #insert(at: number, added: (Element | string)[]): void {
    for (const child of added) if (child instanceof Element) child.parent = this;
    this.children.splice(at, 0, ...added);
  }

  /** Takes `tag`, `.class`, `[attribute]` and `tag[attribute]`. */
  matches(selector: string): boolean {
    const [, tag, className, attribute] = /^(\w+)?(?:\.([\w-]+))?(?:\[([\w-]+)\])?$/.exec(selector)!;
    return (
      (!tag || tag === this.tag) &&
      (!className || this.getAttribute('class') === className) &&
      (!attribute || this.attributes.has(attribute))
    );
  }

  closest(selector: string): Element | null {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
  }

  querySelectorAll(selector: string): Element[] {
    const inside = this.children.filter((child) => child instanceof Element);
    return inside.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  querySelector(selector: string): Element | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** An element with its attributes and children, as the HTML would write them. */
export function h(tag: string, attributes: Record<string, string> = {}, ...children: (Element | string)[]): Element {
  const element = new Element(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

/** The `document` around a body. */
export function documentOf(body: Element) {
  return {
    body,
    createElement: (tag: string) => new Element(tag),
    getElementById: (id: string) =>
      body.querySelectorAll('[id]').find((element) => element.getAttribute('id') === id) ?? null,
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  };
}
