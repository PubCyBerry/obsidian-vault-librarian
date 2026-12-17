/*
 * The output schema of an MCP tool for codemode scripts, ported from pi-mcp 1.10.0
 * (dist/result-schema.js), which is not a dependency here.
 *
 * The license of the Pi repository (github.com/earendil-works/pi, LICENSE at v1.10.0):
 *
 * MIT License
 *
 * Copyright (c) 2026 Earendil Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * MCP content blocks as one compact type with the fields of text and image blocks, which scripts
 * read most.
 */
const CONTENT_BLOCK_SCHEMA = {
	title: 'McpContent',
	type: 'object',
	properties: {
		type: { enum: ['text', 'image', 'audio', 'resource_link', 'resource'] },
		text: { type: 'string' },
		data: { type: 'string' },
		mimeType: { type: 'string' },
	},
	required: ['type'],
	additionalProperties: true,
};

/**
 * Output schema of an MCP tool: the `CallToolResult` scripts receive (without `_meta`), with the
 * tool's own output schema as `structuredContent`. Without one, structured content may be any JSON
 * value.
 */
export function createMcpResultSchema(structuredContentSchema?: unknown): Record<string, unknown> {
	return {
		type: 'object',
		properties: {
			content: { type: 'array', items: CONTENT_BLOCK_SCHEMA },
			structuredContent: structuredContentSchema
				? relocateSchema(structuredContentSchema, '#/properties/structuredContent')
				: {},
			isError: { type: 'boolean' },
		},
		required: ['content'],
		// Fields newer protocol versions add.
		additionalProperties: true,
	};
}

/** Keywords whose values are data, so a `$ref` key in them is not a reference. */
const SCHEMA_DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);
/** Keywords whose values map names to schemas, so their keys are names, not keywords. */
const SCHEMA_MAP_KEYWORDS = new Set([
	'properties',
	'patternProperties',
	'dependentSchemas',
	'dependencies',
	'$defs',
	'definitions',
]);

/**
 * `schema` as a subschema at the JSON pointer `pointer` of another schema: its local references
 * (`#`, `#/$defs/Item`) are rewritten to point below `pointer`, so they resolve to the same
 * subschemas as before.
 */
function relocateSchema(schema: unknown, pointer: string): unknown {
	// The server's schema is wire input of any JSON shape.
	if (Array.isArray(schema)) return schema.map((item) => relocateSchema(item, pointer));
	if (typeof schema !== 'object' || schema === null) return schema;
	const relocated: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
		if (
			key === '$ref' &&
			typeof value === 'string' &&
			(value === '#' || value.startsWith('#/'))
		)
			relocated[key] = `${pointer}${value.slice(1)}`;
		else if (SCHEMA_DATA_KEYWORDS.has(key)) relocated[key] = value;
		else if (
			SCHEMA_MAP_KEYWORDS.has(key) &&
			typeof value === 'object' &&
			value !== null &&
			!Array.isArray(value)
		)
			relocated[key] = Object.fromEntries(
				Object.entries(value as Record<string, unknown>).map(([name, subschema]) => [
					name,
					relocateSchema(subschema, pointer),
				]),
			);
		else relocated[key] = relocateSchema(value, pointer);
	}
	return relocated;
}
