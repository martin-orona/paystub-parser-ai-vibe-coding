import { readFile } from 'fs/promises';

/**
 * Configuration for extracting a single field value
 */
interface FieldExtractorObject {
    type: 'hard_coded' | 'regex';
    value?: string; // For hard_coded type
    pattern?: string; // For regex type (future)
    flags?: string; // For regex type (future)
}

type FieldExtractor = FieldExtractorObject | string; // string refers to a named regex group

interface SectionConfig {
    find: {
        [fieldKey: string]: FieldExtractor;
    };
    find_pattern?: string; // regex with named capture groups
}

/**
 * Rules structure from regex.rules.json
 */
interface RulesConfig {
    rules: {
        [sectionKey: string]: SectionConfig;
    };
}

/**
 * Loads regex parsing rules from a JSON file
 * @param rulesFilePath - Path to the rules JSON file
 * @returns Parsed rules configuration
 */
export async function loadRules(rulesFilePath: string): Promise<RulesConfig> {
    const content = await readFile(rulesFilePath, 'utf8');
    return JSON.parse(content) as RulesConfig;
}

/**
 * Extracts pay data from raw PDF text using the provided rules
 * @param rawText - The raw text extracted from the PDF
 * @param rules - The rules configuration
 * @returns Extracted pay data object
 */
export function extractPayData(rawText: string, rules: RulesConfig): Record<string, any> {
    const payData: Record<string, any> = {};

    for (const [sectionKey, sectionConfig] of Object.entries(rules.rules)) {
        const sectionData: Record<string, any> = {};

        // If a find_pattern is provided, execute it once and capture named groups
        let namedGroups: Record<string, string> | undefined;
        if (sectionConfig.find_pattern) {
            try {
                const re = new RegExp(sectionConfig.find_pattern, 'm');
                const match = re.exec(rawText);
                namedGroups = (match && (match.groups as Record<string, string>)) || undefined;
            } catch (_err) {
                // Invalid regex: leave namedGroups undefined, fields relying on it will yield null
                namedGroups = undefined;
            }
        }

        for (const [fieldKey, extractor] of Object.entries(sectionConfig.find)) {
            const value = extractField(rawText, extractor, namedGroups);
            sectionData[fieldKey] = value;
        }

        payData[sectionKey] = sectionData;
    }

    return payData;
}

/**
 * Extracts a single field value based on the extractor configuration
 * - If extractor is a string, it is treated as the name of a regex group from section's find_pattern
 * - If extractor is an object, use its type-specific behavior
 * @param rawText - The raw text to search
 * @param extractor - The field extractor configuration or group name
 * @param namedGroups - Named capture groups from section-level find_pattern
 * @returns Extracted value or null if not found
 */
function extractField(rawText: string, extractor: FieldExtractor, namedGroups?: Record<string, string>): string | null {
    if (typeof extractor === 'string') {
        // Treat as group name reference
        if (!namedGroups) return null;
        return namedGroups[extractor] ?? null;
    }

    switch (extractor.type) {
        case 'hard_coded':
            return extractor.value ?? null;
        case 'regex':
            // Future implementation: use extractor.pattern/flags against rawText
            return null;
        default:
            return null;
    }
}
