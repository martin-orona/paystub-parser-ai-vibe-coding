import { program } from 'commander';
import { readdir, stat } from 'fs/promises';
import { join, basename } from 'path';
import { parsePaystub, type PaystubData } from './parser';

interface CliArgs {
    directory: string;
    file?: string;
    filePattern?: string;
    filePatternFlags?: string;
    payDataRegexParsingRules?: string;
    format: 'json' | 'csv';
    output?: string;
    verbose: boolean;
    continue: boolean;
    pdfContentIncludeHorizontalLines?: boolean;
    pdfContentRawText?: boolean;
}

/**
 * Main entry point for the paystub parser CLI
 */
export async function main(args?: string[]): Promise<void> {
    const options = parseCommandLine(args);

    if (options.verbose) {
        console.log('Paystub Parser - Starting...');
        console.log('Options:', JSON.stringify(options, null, 2));
    }

    try {
        // Validate directory exists
        await validateDirectory(options.directory);

        // Determine which files to process
        const filesToProcess = await getFilesToProcess(options);

        if (filesToProcess.length === 0) {
            console.warn('No files found to process');
            return;
        }

        if (options.verbose) {
            console.log(`Found ${filesToProcess.length} file(s) to process`);
            filesToProcess.forEach(file => console.log(`  - ${file}`));
        }

        // Process each file
        const results: PaystubData[] = [];
        for (const filePath of filesToProcess) {
            try {
                if (options.verbose) {
                    console.log(`\nProcessing: ${basename(filePath)}`);
                }

                const data = await parsePaystub(filePath, { horizontalLines: options.pdfContentIncludeHorizontalLines, rawText: options.pdfContentRawText });
                results.push(data);

                if (options.verbose) {
                    console.log(`  ✓ Successfully parsed`);
                }
            } catch (error) {
                const errorMsg = error instanceof Error ? error.message : String(error);
                console.error(`  ✗ Failed: ${errorMsg}`);

                if (!options.continue) {
                    throw error;
                }
            }
        }

        // Summary
        console.log(`\nProcessed ${results.length} of ${filesToProcess.length} file(s)`);

    } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

/**
 * Validates that the provided path is a valid directory
 * @param directoryPath - Path to validate
 * @throws Error if path does not exist or is not a directory
 */
async function validateDirectory(directoryPath: string): Promise<void> {
    try {
        const dirStats = await stat(directoryPath);
        if (!dirStats.isDirectory()) {
            throw new Error(`Path is not a directory: ${directoryPath}`);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error(`Directory does not exist: ${directoryPath}`);
        }
        throw error;
    }
}

function parseCommandLine(args: string[] | undefined): CliArgs {
    program
        .name('paystub-parser')
        .description('Parse PDF paystubs and extract structured financial data')
        .requiredOption('-d, --directory <path>', 'Directory containing paystub PDF files')
        .option('--file <filename>', 'Specific file to parse (relative to directory)')
        .option('--file-pattern <regex>', 'Regex pattern to filter files')
        .option('--file-pattern-flags <flags>', 'Regex flags (e.g., "i", "im")')
        .option('--pay-data-regex-parsing-rules <path>', 'JSON file with regex parsing rules')
        .option('--pdf-content:include-horizontal-lines', 'Include horizontal line markers in extracted text', false)
        .option('--pdf-content:raw-text', 'Use pdf-parse default text extraction (no custom grouping)', false)
        .option('-f, --format <type>', 'Output format (json|csv)', 'json')
        .option('-o, --output <path>', 'Output file path')
        .option('-v, --verbose', 'Verbose logging', false)
        .option('--continue', 'Continue on errors during batch processing', false);

    program.parse(args || process.argv);
    const rawOpts = program.opts<Record<string, any>>();
    // Normalize commander keys that include ':' into camelCase properties we use in code
    const options: CliArgs = {
        ...(rawOpts as any),
        pdfContentIncludeHorizontalLines: rawOpts['pdfContent:includeHorizontalLines'] ?? rawOpts.pdfContentIncludeHorizontalLines ?? false,
        pdfContentRawText: rawOpts['pdfContent:rawText'] ?? rawOpts.pdfContentRawText ?? false,
    } as CliArgs;
    return options;
}

/**
 * Determine which files to process based on CLI arguments
 */
async function getFilesToProcess(options: CliArgs): Promise<string[]> {
    // If --file is specified, use only that file
    if (options.file) {
        const filePath = join(options.directory, options.file);
        const fileStats = await stat(filePath);
        if (!fileStats.isFile()) {
            throw new Error(`Specified file not found: ${options.file}`);
        }
        return [filePath];
    }

    // Read all files in directory
    const allFiles = await readdir(options.directory);
    let pdfFiles = allFiles
        .filter(file => file.toLowerCase().endsWith('.pdf'))
        .map(file => join(options.directory, file));

    // Apply file pattern filter if specified
    if (options.filePattern) {
        const flags = options.filePatternFlags || '';
        const pattern = new RegExp(options.filePattern, flags);

        pdfFiles = pdfFiles.filter(filePath => {
            const fileName = basename(filePath);
            return pattern.test(fileName);
        });

        if (options.verbose) {
            console.log(`Applied pattern: ${options.filePattern} with flags: ${flags || 'none'}`);
        }
    }

    return pdfFiles;
}

// Execute if run directly
if (require.main === module) {
    main().catch(error => {
        console.error('Fatal error:', error);
        process.exit(1);
    });
}
