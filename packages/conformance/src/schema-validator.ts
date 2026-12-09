// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-dependency JSON Schema (Draft 2020-12 subset) structural validator
 * for Agent OS Open Protocol v1.0 wire artifacts (`@agent-os-protocol/conformance`).
 */

export interface JsonSchemaNode {
  $schema?: string;
  $id?: string;
  title?: string;
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  pattern?: string;
  minLength?: number;
  minItems?: number;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
}

function validateNode(schema: JsonSchemaNode, value: unknown, path: string, errors: string[]): void {
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} is not in enum [${schema.enum.join(', ')}]`);
    return;
  }

  if (schema.type) {
    switch (schema.type) {
      case 'null':
        if (value !== null) errors.push(`${path}: expected null`);
        return;
      case 'boolean':
        if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`);
        return;
      case 'string':
        if (typeof value !== 'string') {
          errors.push(`${path}: expected string`);
          return;
        }
        if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
          errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
        }
        if (schema.pattern) {
          const re = new RegExp(schema.pattern);
          if (!re.test(value)) {
            errors.push(`${path}: string did not match pattern ${schema.pattern}`);
          }
        }
        return;
      case 'number':
      case 'integer':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          errors.push(`${path}: expected ${schema.type}`);
          return;
        }
        if (schema.type === 'integer' && !Number.isInteger(value)) {
          errors.push(`${path}: expected integer`);
        }
        if (typeof schema.minimum === 'number' && value < schema.minimum) {
          errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
        }
        if (typeof schema.maximum === 'number' && value > schema.maximum) {
          errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
        }
        return;
      case 'array':
        if (!Array.isArray(value)) {
          errors.push(`${path}: expected array`);
          return;
        }
        if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
          errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
        }
        if (schema.items) {
          for (let i = 0; i < value.length; i += 1) {
            validateNode(schema.items, value[i], `${path}[${i}]`, errors);
          }
        }
        return;
      case 'object': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          errors.push(`${path}: expected object`);
          return;
        }
        const obj = value as Record<string, unknown>;
        if (Array.isArray(schema.required)) {
          for (const reqKey of schema.required) {
            if (!(reqKey in obj) || obj[reqKey] === undefined) {
              errors.push(`${path}: missing required property "${reqKey}"`);
            }
          }
        }
        if (schema.properties) {
          for (const [k, propSchema] of Object.entries(schema.properties)) {
            if (k in obj && obj[k] !== undefined) {
              validateNode(propSchema, obj[k], `${path}.${k}`, errors);
            }
          }
        }
        if (schema.additionalProperties === false && schema.properties) {
          for (const k of Object.keys(obj)) {
            if (!(k in schema.properties)) {
              errors.push(`${path}: unexpected additional property "${k}"`);
            }
          }
        }
        return;
      }
    }
  }
}

export function validateJsonSchema(schema: JsonSchemaNode, value: unknown): SchemaValidationResult {
  const errors: string[] = [];
  validateNode(schema, value, '$', errors);
  return { valid: errors.length === 0, errors };
}
