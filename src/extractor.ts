import { readFile } from 'fs/promises';

/**
 * Configuration for extracting a single field value
 */
interface FieldExtractorObject {
    type: 'hard_coded' | 'table_body' | 'table_header' | 'table_summary';
    value: string | string[]; // For hard_coded: the literal value; For table_*: the regex pattern (string or array of strings)
}

/**
 * Configuration for a field that references a group from find_pattern
 */
interface FieldExtractorGroup {
    group: string; // References a named capture group from find_pattern
}

type FieldExtractor = FieldExtractorObject | FieldExtractorGroup;

/**
 * Pattern configuration for extracting multiple fields with a single regex
 */
interface FindPattern {
    type: 'hard_coded' | 'table_body' | 'table_header' | 'table_summary';
    value: string | string[];
}

interface SectionConfig {
    // Regex to identify the table. Can be a direct pattern string, or an object specifying
    // how to join multiple header tokens (useful for headers like: Earnings | Rate | Hours | Amount | YTD)
    table_header: string | { join_string: string; values: string[] };
    find: {
        [fieldKey: string]: FieldExtractor;
    };
    // Optional: A single pattern that captures multiple named groups
    find_pattern?: FindPattern;
}

/**
 * Rules structure from regex.rules.json
 */
interface RulesConfig {
    variables?: Record<string, string>;
    core_queries: {
        table: string; // Template with {{table_header}} marker
    };
    rules: {
        [sectionKey: string]: SectionConfig;
    };
}

/**
 * Loads regex parsing rules from a JSON file and replaces variable markers
 * @param rulesFilePath - Path to the rules JSON file
 * @returns Parsed rules configuration with variables replaced
 */
export async function loadRules(rulesFilePath: string): Promise<RulesConfig> {
    const content = await readFile(rulesFilePath, 'utf8');
    let rules = JSON.parse(content) as RulesConfig;

    // Replace variable markers in the rules
    if (rules.variables) {
        rules = replaceVariables(rules, rules.variables);
    }

    // Normalize array values to strings
    rules = normalizeArrayValues(rules);

    return rules;
}

/**
 * Recursively replaces variable markers ({{variable_name}}) in all string values
 * @param obj - The object to process
 * @param variables - The variables to replace
 * @returns Object with variables replaced
 */
function replaceVariables(obj: any, variables: Record<string, string>): any {
    if (typeof obj === 'string') {
        // Replace all variable markers in the string
        let result = obj;
        for (const [key, value] of Object.entries(variables)) {
            const marker = `{{${key}}}`;
            result = result.replace(new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), value);
        }
        return result;
    } else if (Array.isArray(obj)) {
        return obj.map(item => replaceVariables(item, variables));
    } else if (obj !== null && typeof obj === 'object') {
        const result: any = {};
        for (const [key, value] of Object.entries(obj)) {
            result[key] = replaceVariables(value, variables);
        }
        return result;
    }
    return obj;
}

/**
 * Flattens nested arrays recursively into a single-level array
 * @param arr - The array to flatten
 * @returns Flattened array
 */
function flattenArray(arr: any[]): any[] {
    const result: any[] = [];
    for (const item of arr) {
        if (Array.isArray(item)) {
            result.push(...flattenArray(item));
        } else {
            result.push(item);
        }
    }
    return result;
}

/**
 * Normalizes array values in FieldExtractor objects by joining them into a single string
 * @param obj - The object to process
 * @returns Object with array values normalized to strings
 */
function normalizeArrayValues(obj: any): any {
    if (obj !== null && typeof obj === 'object') {
        if (Array.isArray(obj)) {
            return obj.map(item => normalizeArrayValues(item));
        }

        const result: any = {};
        for (const [key, value] of Object.entries(obj)) {
            // Special handling for 'value' property in field extractors and 'table' in core_queries
            if ((key === 'value' || key === 'table') && Array.isArray(value)) {
                // Flatten nested arrays and join into a single string
                const flattened = flattenArray(value);
                result[key] = flattened.join('');
            } else if (key === 'table_header' && value && typeof value === 'object' && !Array.isArray(value)) {
                // Support object form: { join_string: string, values: string[] }
                const joinStr = (value as any).join_string;
                const vals = (value as any).values;
                if (Array.isArray(vals) && typeof joinStr === 'string') {
                    const flattenedVals = flattenArray(vals);
                    result[key] = flattenedVals.join(joinStr);
                } else {
                    // Fallback: recursively normalize
                    result[key] = normalizeArrayValues(value);
                }
            } else {
                result[key] = normalizeArrayValues(value);
            }
        }
        return result;
    }
    return obj;
}

/**
 * Extracts pay data from raw PDF text using the provided rules
 * @param rawText - The raw text extracted from the PDF
 * @param rules - The rules configuration
 * @param verbose - Enable debug logging
 * @returns Extracted pay data object
 */
export function extractPayData(rawText: string, rules: RulesConfig, verbose?: boolean): Record<string, any> {
    const payData: Record<string, any> = {};

    for (const [sectionKey, sectionConfig] of Object.entries(rules.rules)) {
        if (verbose) {
            console.log(`\n[DEBUG] Processing section: ${sectionKey}`);
        }

        const sectionData: Record<string, any> = {};

        // Step 4.d.1: Build the table query by replacing {{table_header}} with the rule's table_header
        const headerPattern = typeof sectionConfig.table_header === 'string' ? sectionConfig.table_header : '';
        const tableQuery = rules.core_queries.table.replace('{{table_header}}', headerPattern);

        if (verbose) {
            console.log(`[DEBUG] Table header pattern: ${sectionConfig.table_header}`);
            console.log(`[DEBUG] Generated table query: ${tableQuery}`);
        }

        // Step 4.d.2: Execute the query against the tabular PDF data
        let tableMatch: RegExpExecArray | null = null;
        try {
            const tableRegex = new RegExp(tableQuery, 'sim'); // 'sim' flags for dotall, case-insensitive, and multiline
            tableMatch = tableRegex.exec(rawText);

            if (verbose) {
                console.log(`[DEBUG] Table match found: ${tableMatch !== null}`);
                if (tableMatch?.groups) {
                    console.log(`[DEBUG] Table capture groups:`, Object.keys(tableMatch.groups));
                    if (tableMatch.groups.table_header) {
                        console.log(`[DEBUG] table_header content (first 100 chars): ${tableMatch.groups.table_header.substring(0, 100)}`);
                    }
                    if (tableMatch.groups.table_body) {
                        console.log(`[DEBUG] table_body content (first 200 chars): ${tableMatch.groups.table_body.substring(0, 200)}`);
                    }
                    if (tableMatch.groups.table_summary !== undefined) {
                        console.log(`[DEBUG] table_summary content (length: ${tableMatch.groups.table_summary?.length}): "${tableMatch.groups.table_summary?.substring(0, 200)}"`);
                    }
                }
            }
        } catch (err) {
            if (verbose) {
                console.log(`[DEBUG] Table regex error:`, err);
            }
        }

        // Extract the table capture groups
        const tableGroups = tableMatch?.groups as Record<string, string> | undefined;

        // Check if this section uses find_pattern for multi-field extraction
        if (sectionConfig.find_pattern) {
            // Use find_pattern to extract all fields at once
            const patternGroups = extractWithPattern(sectionConfig.find_pattern, tableGroups, verbose);

            // Map the captured groups to field keys
            for (const [fieldKey, extractor] of Object.entries(sectionConfig.find)) {
                if ('group' in extractor) {
                    // This field references a group from find_pattern
                    const groupName = extractor.group;
                    sectionData[fieldKey] = patternGroups?.[groupName] ?? null;

                    if (verbose) {
                        console.log(`\n[DEBUG] Field '${fieldKey}' using group '${groupName}': ${sectionData[fieldKey]}`);
                    }
                } else {
                    // This field has its own extractor
                    if (verbose) {
                        console.log(`\n[DEBUG] Extracting field: ${fieldKey}`);
                        console.log(`[DEBUG] Extractor type: ${extractor.type}`);
                        console.log(`[DEBUG] Extractor value: ${extractor.value}`);
                    }

                    const value = extractField(extractor, tableGroups, verbose);
                    sectionData[fieldKey] = value;

                    if (verbose) {
                        console.log(`[DEBUG] Extracted value: ${value}`);
                    }
                }
            }
        } else {
            // Step 4.d.3 & 4.d.4: For each field, run its regex against the appropriate capture group
            for (const [fieldKey, extractor] of Object.entries(sectionConfig.find)) {
                if ('group' in extractor) {
                    if (verbose) {
                        console.log(`\n[DEBUG] Field '${fieldKey}' references group '${extractor.group}' but no find_pattern defined`);
                    }
                    sectionData[fieldKey] = null;
                    continue;
                }

                if (verbose) {
                    console.log(`\n[DEBUG] Extracting field: ${fieldKey}`);
                    console.log(`[DEBUG] Extractor type: ${extractor.type}`);
                    console.log(`[DEBUG] Extractor value: ${extractor.value}`);
                }

                const value = extractField(extractor, tableGroups, verbose);
                sectionData[fieldKey] = value;

                if (verbose) {
                    console.log(`[DEBUG] Extracted value: ${value}`);
                }
            }
        }

        payData[sectionKey] = sectionData;
    }

    return payData;
}

/**
 * Extracts multiple fields using a single find_pattern regex
 * @param pattern - The find_pattern configuration
 * @param tableGroups - Named capture groups from the table query
 * @param verbose - Enable debug logging
 * @returns Object with captured group names and values
 */
function extractWithPattern(pattern: FindPattern, tableGroups?: Record<string, string>, verbose?: boolean): Record<string, string> | null {
    // Normalize value to string if it's an array
    const value = Array.isArray(pattern.value) ? pattern.value.join('') : pattern.value;

    if (!tableGroups) {
        if (verbose) {
            console.log(`[DEBUG] No table groups available for find_pattern`);
        }
        return null;
    }

    // Get the text from the appropriate capture group
    const targetText = tableGroups[pattern.type];
    if (!targetText) {
        if (verbose) {
            console.log(`[DEBUG] No text found in capture group: ${pattern.type} for find_pattern`);
        }
        return null;
    }

    if (verbose) {
        console.log(`[DEBUG] find_pattern target text from ${pattern.type} (first 200 chars): ${targetText.substring(0, 200)}`);
        console.log(`[DEBUG] find_pattern regex: ${value}`);
    }

    // Run the pattern regex against the target text
    try {
        const fieldRegex = new RegExp(value, 'sim');
        const match = fieldRegex.exec(targetText);

        if (verbose) {
            console.log(`[DEBUG] find_pattern matched: ${match !== null}`);
            if (match?.groups) {
                console.log(`[DEBUG] find_pattern capture groups:`, match.groups);
            }
        }

        // Return all named capture groups
        if (match?.groups) {
            return match.groups as Record<string, string>;
        }
        return null;
    } catch (err) {
        if (verbose) {
            console.log(`[DEBUG] find_pattern regex error:`, err);
        }
        return null;
    }
}

/**
 * Extracts a single field value based on the extractor configuration
 * @param extractor - The field extractor configuration
 * @param tableGroups - Named capture groups from the table query (table, table_header, table_body, table_summary)
 * @param verbose - Enable debug logging
 * @returns Extracted value or null if not found
 */
function extractField(extractor: FieldExtractorObject, tableGroups?: Record<string, string>, verbose?: boolean): string | null {
    // Normalize value to string if it's an array (safety check)
    const value = Array.isArray(extractor.value) ? extractor.value.join('') : extractor.value;

    switch (extractor.type) {
        case 'hard_coded':
            return value ?? null;

        case 'table_body':
        case 'table_header':
        case 'table_summary': {
            if (!tableGroups) {
                if (verbose) {
                    console.log(`[DEBUG] No table groups available for ${extractor.type}`);
                }
                return null;
            }

            // Get the text from the appropriate capture group
            const targetText = tableGroups[extractor.type];
            if (!targetText) {
                if (verbose) {
                    console.log(`[DEBUG] No text found in capture group: ${extractor.type}`);
                }
                return null;
            }

            if (verbose) {
                console.log(`[DEBUG] Target text from ${extractor.type} (first 200 chars): ${targetText.substring(0, 200)}`);
                console.log(`[DEBUG] Field regex pattern: ${value}`);
            }

            // Run the field's regex against that text
            try {
                const fieldRegex = new RegExp(value, 'sim');
                const match = fieldRegex.exec(targetText);

                if (verbose) {
                    console.log(`[DEBUG] Field regex matched: ${match !== null}`);
                    if (match?.groups) {
                        console.log(`[DEBUG] Field capture groups:`, match.groups);
                    }
                }

                // Return the first named capture group value found (skip undefined)
                if (match?.groups) {
                    const captureGroups = match.groups as Record<string, string>;
                    const values = Object.values(captureGroups).filter(v => v !== undefined);
                    return values.length > 0 ? values[0] : null;
                }
                return null;
            } catch (err) {
                if (verbose) {
                    console.log(`[DEBUG] Field regex error:`, err);
                }
                return null;
            }
        }

        default:
            return null;
    }
}
