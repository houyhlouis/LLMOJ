import { ApiSchema, type SchemaObject } from "@nestjs/swagger";

import { AiError } from "../ai.types";

/** One declaration supplies validation, the TypeScript shape and the OpenAPI model. */
export interface Schema<T> {
  parse(value: unknown): T;
  spec: SchemaObject;
  optional?: true;
}
export type Parsed<S extends Schema<unknown>> = ReturnType<S["parse"]>;
type Fields = Record<string, Schema<unknown>>;
type RequiredNames<F extends Fields> = { [K in keyof F]: F[K] extends { optional: true } ? never : K }[keyof F];
type Shape<F extends Fields> = {
  [K in RequiredNames<F>]: Parsed<F[K]>;
} & {
  [K in Exclude<keyof F, RequiredNames<F>>]?: Parsed<F[K]>;
};

export function check(valid: unknown): asserts valid {
  if (!valid) throw new AiError("INVALID_AI_CONTRACT");
}

export function object<F extends Fields>(fields: F): Schema<Shape<F>> {
  const keys = Object.keys(fields);
  const required = keys.filter(k => !fields[k].optional);
  return {
    spec: {
      type: "object",
      additionalProperties: false,
      ...(required.length ? { required } : {}),
      properties: Object.fromEntries(keys.map(k => [k, fields[k].spec]))
    },
    parse(value) {
      check(value && typeof value === "object" && !Array.isArray(value));
      check(Object.keys(value).every(k => keys.includes(k)));
      const result = {};
      for (const key of keys) {
        const present = Object.prototype.hasOwnProperty.call(value, key);
        if (!present && fields[key].optional) continue;
        check(present);
        result[key] = fields[key].parse(value[key]);
      }
      return result as Shape<F>;
    }
  };
}

export function optional<T>(schema: Schema<T>) {
  return { ...schema, optional: true as const };
}

export function nullable<T>(schema: Schema<T>): Schema<T | null> {
  return { spec: { ...schema.spec, nullable: true }, parse: value => (value === null ? null : schema.parse(value)) };
}

export function refine<T>(schema: Schema<T>, valid: (parsed: T) => boolean): Schema<T> {
  return {
    ...schema,
    parse(value) {
      const parsed = schema.parse(value);
      check(valid(parsed));
      return parsed;
    }
  };
}

export function list<T>(item: Schema<T>, maxItems: number, minItems = 0): Schema<T[]> {
  return {
    spec: { type: "array", items: item.spec, minItems, maxItems },
    parse(value) {
      check(Array.isArray(value) && value.length >= minItems && value.length <= maxItems);
      return Array.from(value, entry => item.parse(entry));
    }
  };
}

export function choice<const T extends readonly (string | number)[]>(...values: T): Schema<T[number]> {
  return {
    spec: { type: typeof values[0] === "number" ? "integer" : "string", enum: [...values] },
    parse(value) {
      check(values.includes(value as T[number]));
      return value as T[number];
    }
  };
}

export function integer(minimum = 0, maximum = Number.MAX_SAFE_INTEGER): Schema<number> {
  return {
    spec: { type: "integer", minimum, maximum },
    parse(value) {
      check(typeof value === "number" && Number.isSafeInteger(value) && minimum <= value && value <= maximum);
      return value;
    }
  };
}

export function literal<T extends boolean>(value: T): Schema<T> {
  return {
    spec: { type: "boolean", enum: [value] },
    parse(input) {
      check(input === value);
      return value;
    }
  };
}

// The generated client treats boolean enums as strings.
export const confirmed: Schema<true> = {
  ...literal(true),
  spec: { type: "boolean", not: { enum: [false] }, description: "Must be true." }
};

export const flag: Schema<boolean> = {
  spec: { type: "boolean" },
  parse(value) {
    check(typeof value === "boolean");
    return value;
  }
};

export function string(maxLength: number, pattern?: RegExp, format?: string, minLength = 1): Schema<string> {
  return {
    spec: { type: "string", minLength, maxLength, pattern: pattern?.source, format },
    parse(value) {
      check(
        typeof value === "string" &&
          value.length >= minLength &&
          value.length <= maxLength &&
          (!pattern || pattern.test(value))
      );
      return value;
    }
  };
}

export const uuid = string(36, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/, "uuid");
export const digest = string(64, /^[a-f0-9]{64}$/);
export const instant = refine(
  string(24, undefined, "date-time"),
  value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value && value >= "1000"
);
export const serial = refine(string(19, /^(0|[1-9][0-9]*)$/), value => BigInt(value) <= BigInt("9223372036854775807"));
export const version = choice(1);
export const positive = integer(1, 2147483647);

export function dto<T extends object>(name: string, schema: Schema<T>) {
  class Model {}
  Object.defineProperty(Model, "name", { value: name });
  ApiSchema({ name, ...schema.spec })(Model);
  return Model as new () => T;
}
