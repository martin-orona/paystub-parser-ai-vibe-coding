import { program } from 'commander';
import { readdir, stat, writeFile, readFile } from 'fs/promises';
import { join, basename, isAbsolute, dirname } from 'path';
import { parsePaystub, type PaystubData, loadPdfContent } from './parser';
import { loadRules, extractPayData } from './extractor';
import { formatPayDataAsCSV } from './output/csv';
import { writePayDataAsExcel } from './output/excel';

interface CliArgs {
    directory?: string;
    file?: string[];
    filePattern?: string;
    filePatternFlags?: string;
    inputRawPdfFile?: string; // --input:raw_pdf <path>
    payDataRegexParsingRules?: string;
    output?: string;
    outputFile?: string; // --output:file <path|name>
    outputRawText?: boolean; // --output:raw_text
    outputUnprocessedText?: boolean; // --output:unprocessed_text
    outputUnformatted?: boolean; // --output:unformatted
    outputConsole?: boolean; // --output:console
    outputCsv?: boolean; // --output:csv
    outputJson?: boolean; // --output:json
    outputExcel?: boolean; // --output:excel
    outputRawPdf?: boolean; // --output:raw_pdf
    outputRawPdfOmitBinary?: boolean; // --output:raw_pdf:omit-binary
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
        // Ensure we have at least one way to locate input
        if (!options.directory && !options.file && !options.inputRawPdfFile) {
            throw new Error('You must provide either --directory, --file, or --input:raw_pdf');
        }

        // Validate directory exists unless using a raw PDF input file override
        if (!options.inputRawPdfFile && options.directory) {
            await validateDirectory(options.directory);
        }

        // Determine which files to process
        const filesToProcess = options.inputRawPdfFile
            ? [options.inputRawPdfFile]
            : await getFilesToProcess(options);

        if (filesToProcess.length === 0) {
            console.warn('No files found to process');
            return;
        }

        if (options.verbose) {
            console.log(`Found ${filesToProcess.length} file(s) to process`);
            filesToProcess.forEach(file => console.log(`  - ${file}`));
        }

        // Load extraction rules if not in raw output mode
        let rules = null;
        if (!options.outputRawText && !options.outputRawPdf && !options.outputUnprocessedText) {
            const rulesPath = options.payDataRegexParsingRules || 'src/regex.rules.json';
            rules = await loadRules(rulesPath);
            if (options.verbose) {
                console.log(`Loaded extraction rules from: ${rulesPath}`);
            }
        }

        // Process each file
        const results: PaystubData[] = [];
        const rawTexts: Array<{ file: string; text: string }> = [];
        const unprocessedTexts: Array<{ file: string; text: string }> = [];
        const unformattedDataList: Array<{ file: string; data: Record<string, any> }> = [];
        const extractedDataList: Array<{ file: string; data: Record<string, any> }> = [];
        const rawPdfObjects: Array<{ file: string; data: any }> = [];

        for (const filePath of filesToProcess) {
            try {
                if (options.verbose) {
                    console.log(`\nProcessing: ${basename(filePath)}`);
                }

                if (options.inputRawPdfFile) {
                    // Read pre-extracted raw PDF JSON
                    const jsonRaw = await readFile(filePath, 'utf8');
                    const rawObj = JSON.parse(jsonRaw);

                    // Determine which text to use based on output mode
                    let text: string;
                    if (options.outputRawText) {
                        // For raw text output, use simple reconstruction
                        text = rawObj?.text?.text;
                        if (!text && Array.isArray(rawObj?.pagesDetailed)) {
                            text = buildTextFromPagesDetailed(rawObj.pagesDetailed);
                        }
                        if (!text) {
                            throw new Error('Invalid raw PDF content: missing text or pagesDetailed');
                        }
                        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                        rawTexts.push({ file: basename(filePath), text });
                    } else if (options.outputUnprocessedText || rules) {
                        // For unprocessed text or extraction, process pagesDetailed through table parsing
                        // This allows PII to be scrubbed from the pagesDetailed data while still getting
                        // properly formatted table output
                        if (!Array.isArray(rawObj?.pagesDetailed)) {
                            throw new Error('Invalid raw PDF content: missing pagesDetailed for table processing');
                        }

                        // Process through table parsing logic using the structured page data
                        const { processRawPdfPages } = await import('./parser.js');
                        text = processRawPdfPages(rawObj.pagesDetailed, options.verbose);
                        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

                        if (options.outputUnprocessedText) {
                            unprocessedTexts.push({ file: basename(filePath), text });
                        } else if (options.outputUnformatted && rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            unformattedDataList.push({ file: basename(filePath), data: extractedData });
                            extractedDataList.push({ file: basename(filePath), data: extractedData });
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data (Unformatted) ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        } else if (rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            extractedDataList.push({ file: basename(filePath), data: extractedData });
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        }
                    } else {
                        // No output mode specified - shouldn't reach here but handle it
                        throw new Error('No output mode specified for raw_pdf input');
                    }
                } else if (options.outputRawPdf) {
                    const buffer = await readFile(filePath);
                    // eslint-disable-next-line @typescript-eslint/no-var-requires
                    const pdfMod: any = require('pdf-parse');
                    // Ensure pdf.js has access to its bundled standard fonts in Node for all code paths
                    let standardFontDataUrl = '';
                    try {
                        const pkgPath = require.resolve('pdfjs-dist/package.json');
                        const dir = join(dirname(pkgPath), 'standard_fonts');
                        standardFontDataUrl = dir.endsWith('/') ? dir : dir + '/';
                    } catch { }
                    // Try to set GlobalWorkerOptions on both modern and legacy builds
                    try {
                        const modern = require('pdfjs-dist/build/pdf.js');
                        if (modern?.GlobalWorkerOptions) modern.GlobalWorkerOptions.standardFontDataUrl = standardFontDataUrl;
                    } catch { }
                    try {
                        const legacy = require('pdfjs-dist/legacy/build/pdf.js');
                        if (legacy?.GlobalWorkerOptions) legacy.GlobalWorkerOptions.standardFontDataUrl = standardFontDataUrl;
                    } catch { }
                    let fullObj: any;
                    // Temporarily suppress noisy pdf.js warnings about standardFontDataUrl
                    const originalWarn = console.warn;
                    console.warn = (...args: unknown[]) => {
                        try {
                            const msg = args && args.length > 0 ? String(args[0]) : '';
                            if (/standardFontDataUrl|UnknownErrorException/i.test(msg)) {
                                return; // suppress
                            }
                        } catch { /* ignore */ }
                        // pass through other warnings
                        return (originalWarn as any)(...args);
                    };
                    try {
                        if (typeof pdfMod === 'function') {
                            fullObj = await pdfMod(buffer);
                            // augment with original binary
                            fullObj.binaryBase64 = buffer.toString('base64');
                        } else if (typeof pdfMod.default === 'function') {
                            fullObj = await pdfMod.default(buffer);
                            fullObj.binaryBase64 = buffer.toString('base64');
                        } else {
                            const Parser = pdfMod.PDFParse || pdfMod.default || pdfMod.parser || pdfMod.Parser;
                            if (!Parser) throw new Error('pdf-parse parser class not found');
                            const parser = new Parser(new Uint8Array(buffer), { standardFontDataUrl });
                            const doc = await parser.load();
                            let text = '';
                            try { text = await parser.getText(); } catch { /* ignore */ }
                            let info: any = {};
                            try { info = await parser.getInfo(); } catch { /* ignore */ }
                            const numpages = (doc as any).numPages ?? info?.numpages ?? undefined;
                            const pagesDetailed: Array<any> = [];
                            const detectHorizontalRulesWithRangesLocal = (operatorList: any): Array<{ y: number; x1: number; x2: number }> => {
                                const rules: Array<{ y: number; x1: number; x2: number }> = [];
                                const ops = operatorList.fnArray;
                                const args = operatorList.argsArray;
                                let prevX: number | null = null;
                                let prevY: number | null = null;
                                for (let i = 0; i < ops.length; i++) {
                                    const opArgs = args[i] || [];
                                    if (opArgs.length === 4) {
                                        const [x, y, w, h] = opArgs;
                                        if ([x, y, w, h].every((v: any) => typeof v === 'number')) {
                                            if (Math.abs(h) < 5 && Math.abs(w) > 50) {
                                                const x1 = Math.min(x, x + w);
                                                const x2 = Math.max(x, x + w);
                                                rules.push({ y, x1, x2 });
                                            }
                                        }
                                    }
                                    if (opArgs.length === 2 && typeof opArgs[0] === 'number' && typeof opArgs[1] === 'number') {
                                        const x2 = opArgs[0];
                                        const y2 = opArgs[1];
                                        if (prevX !== null && prevY !== null) {
                                            if (Math.abs(y2 - prevY) < 1 && Math.abs(x2 - prevX) > 50) {
                                                const x1 = Math.min(prevX, x2);
                                                const xMax = Math.max(prevX, x2);
                                                rules.push({ y: prevY, x1, x2: xMax });
                                            }
                                        }
                                        prevX = x2;
                                        prevY = y2;
                                    }
                                }
                                rules.sort((a, b) => b.y - a.y || a.x1 - b.x1);
                                const deduped: Array<{ y: number; x1: number; x2: number }> = [];
                                for (const r of rules) {
                                    const last = deduped[deduped.length - 1];
                                    if (!last || Math.abs(last.y - r.y) > 2 || Math.abs(last.x1 - r.x1) > 2 || Math.abs(last.x2 - r.x2) > 2) {
                                        deduped.push(r);
                                    }
                                }
                                return deduped;
                            };
                            const numPagesInt = (doc as any).numPages || 0;
                            for (let p = 1; p <= numPagesInt; p++) {
                                const page = await doc.getPage(p);
                                const [textContent, operatorList] = await Promise.all([
                                    page.getTextContent(),
                                    page.getOperatorList(),
                                ]);
                                const viewport = page.getViewport({ scale: 1 });
                                const rules = detectHorizontalRulesWithRangesLocal(operatorList);
                                const pageStyles = (textContent as any).styles || {};
                                const items = (textContent.items || []).map((it: any) => {
                                    const tr = it.transform || [];
                                    const style = pageStyles[it.fontName] || {};
                                    const styleFamily = style.fontFamily as string | undefined;
                                    const styleWeight = style.fontWeight as number | string | undefined;
                                    const isBold = Boolean(
                                        (styleFamily && /bold/i.test(styleFamily)) ||
                                        (typeof styleWeight === 'number' && styleWeight >= 600) ||
                                        (typeof styleWeight === 'string' && /(bold|[6-9]00)/i.test(styleWeight))
                                    );
                                    return {
                                        str: it.str,
                                        x: tr[4],
                                        y: tr[5],
                                        fontName: it.fontName,
                                        width: it.width,
                                        height: it.height,
                                        fontSize: it.height,
                                        styleFamily,
                                        isBold,
                                    };
                                });
                                pagesDetailed.push({ number: p, width: viewport.width, height: viewport.height, textItems: items, horizontalRules: rules, styles: pageStyles });
                            }
                            // Conditionally include binaryBase64 based on flag
                            fullObj = options.outputRawPdfOmitBinary
                                ? { numpages, info, text, pagesDetailed }
                                : { numpages, info, text, pagesDetailed, binaryBase64: buffer.toString('base64') };
                        }
                    } finally {
                        console.warn = originalWarn;
                    }
                    rawPdfObjects.push({ file: basename(filePath), data: fullObj });
                } else {
                    // Load raw PDF text
                    let text = await loadPdfContent(filePath, {
                        horizontalLines: options.pdfContentIncludeHorizontalLines,
                        rawText: options.pdfContentRawText,
                        verbose: options.verbose
                    });

                    // Normalize line breaks to \n for easier regex matching
                    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

                    if (options.outputRawText) {
                        // Store raw text for output
                        rawTexts.push({ file: basename(filePath), text });
                    } else if (options.outputUnprocessedText) {
                        // Store parsed/table-formatted text for output (before regex extraction)
                        unprocessedTexts.push({ file: basename(filePath), text });
                    } else if (options.outputUnformatted) {
                        // Extract and store unformatted pay data using rules
                        if (rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            unformattedDataList.push({ file: basename(filePath), data: extractedData });
                            extractedDataList.push({ file: basename(filePath), data: extractedData });

                            // Output to console for debugging
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data (Unformatted) ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        }
                    } else {
                        // Extract structured data using rules
                        if (rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            extractedDataList.push({ file: basename(filePath), data: extractedData });

                            // Output to console for debugging
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        }
                    }
                }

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

        // Output precedence: raw PDF object > raw text
        if (options.outputRawPdf) {
            const content = rawPdfObjects.length === 1
                ? JSON.stringify(rawPdfObjects[0].data, null, 2)
                : rawPdfObjects.map(o => `===== ${o.file} =====\n${JSON.stringify(o.data, null, 2)}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Raw PDF Object Start ---');
                console.log(content);
                console.log('--- Raw PDF Object End ---');
            } else {
                const targetName = options.outputFile || 'raw_pdf.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nRaw PDF object written to: ${resolvedPath}`);
            }
        } else if (options.outputRawText) {
            const content = rawTexts.length === 1
                ? rawTexts[0].text
                : rawTexts.map(rt => `===== ${rt.file} =====\n${rt.text}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Raw PDF Text Start ---');
                console.log(content);
                console.log('--- Raw PDF Text End ---');
            } else {
                const targetName = options.outputFile || 'output.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nRaw PDF text written to: ${resolvedPath}`);
            }
        } else if (options.outputUnprocessedText) {
            const content = unprocessedTexts.length === 1
                ? unprocessedTexts[0].text
                : unprocessedTexts.map(ut => `===== ${ut.file} =====\n${ut.text}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Unprocessed PDF Text Start ---');
                console.log(content);
                console.log('--- Unprocessed PDF Text End ---');
            } else {
                const targetName = options.outputFile || 'output.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nUnprocessed PDF text written to: ${resolvedPath}`);
            }
        } else if (options.outputUnformatted) {
            const content = unformattedDataList.length === 1
                ? JSON.stringify(unformattedDataList[0].data, null, 2)
                : unformattedDataList.map(ud => `===== ${ud.file} =====\n${JSON.stringify(ud.data, null, 2)}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Unformatted Pay Data Start ---');
                console.log(content);
                console.log('--- Unformatted Pay Data End ---');
            } else {
                const targetName = options.outputFile || 'unformatted_data.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nUnformatted pay data written to: ${resolvedPath}`);
            }
        } else if (extractedDataList.length > 0) {
            // Output extracted pay data in requested format (CSV or JSON)
            if (options.outputCsv) {
                const csvContent = formatPayDataAsCSV(extractedDataList, true);
                if (options.outputConsole) {
                    console.log('\n--- Pay Data CSV Start ---');
                    console.log(csvContent);
                    console.log('--- Pay Data CSV End ---');
                } else {
                    const targetName = options.outputFile || options.output || 'output.csv';
                    const resolvedPath = resolveOutputPath(targetName, options.directory);
                    await writeFile(resolvedPath, csvContent, 'utf8');
                    console.log(`\nPay data CSV written to: ${resolvedPath}`);
                }
            } else if (options.outputJson) {
                // JSON format
                const content = extractedDataList.length === 1
                    ? JSON.stringify(extractedDataList[0].data, null, 2)
                    : JSON.stringify(extractedDataList.map(ed => ed.data), null, 2);
                if (options.outputConsole) {
                    console.log('\n--- Pay Data JSON Start ---');
                    console.log(content);
                    console.log('--- Pay Data JSON End ---');
                } else {
                    const targetName = options.outputFile || options.output || 'output.json';
                    const resolvedPath = resolveOutputPath(targetName, options.directory);
                    await writeFile(resolvedPath, content, 'utf8');
                    console.log(`\nPay data JSON written to: ${resolvedPath}`);
                }
            } else if (options.outputExcel) {
                // Excel format
                if (options.outputConsole) {
                    console.warn('\nWarning: --output:excel cannot be used with --output:console (Excel files must be written to disk)');
                    console.log('Writing to default file: output.xlsx');
                }
                const targetName = options.outputFile || options.output || 'output.xlsx';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                writePayDataAsExcel(extractedDataList, resolvedPath);
                console.log(`\nPay data Excel file written to: ${resolvedPath}`);
            }
        }

        // Summary (structured parse currently not implemented, so results may be empty)
        console.log(`\nProcessed ${options.outputRawPdf ? rawPdfObjects.length : options.outputRawText ? rawTexts.length : options.outputUnprocessedText ? unprocessedTexts.length : options.outputUnformatted ? unformattedDataList.length : extractedDataList.length || results.length} of ${filesToProcess.length} file(s)`);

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
        .option('-d, --directory <path>', 'Directory containing paystub PDF files (optional if --file is a full/relative path)')
        .option('--file <files...>', 'Specific file(s) to parse (absolute path, relative to CWD, or relative to --directory)')
        .option('--input:raw_pdf <path>', 'Use previously extracted raw PDF JSON as input instead of reading PDF')
        .option('--file-pattern <regex>', 'Regex pattern to filter files')
        .option('--file-pattern-flags <flags>', 'Regex flags (e.g., "i", "im")')
        .option('--pay-data:regex-parsing-rules <path>', 'JSON file with regex parsing rules', 'src/regex.rules.json')
        .option('--pdf-content:include-horizontal-lines', 'Include horizontal line markers in extracted text', false)
        .option('--pdf-content:raw-text', 'Use pdf-parse default text extraction (no custom grouping)', false)
        .option('--output:file <path>', 'Output file path/name for raw or structured data')
        .option('--output:raw_text', 'Write raw parsed PDF text to output file (no data filtering)', false)
        .option('--output:raw_pdf', 'Output full pdf-parse content object (metadata + text) for test generation', false)
        .option('--output:raw_pdf_omit_binary', 'Omit binaryBase64 from raw_pdf output (keeps only structured data)', false)
        .option('--output:unprocessed_text', 'Output parsed table text without regex extraction', false)
        .option('--output:unformatted', 'Output raw pay data object from regex extraction (unformatted)', false)
        .option('--output:console', 'Output raw parsed PDF text or raw PDF object to console instead of file', false)
        .option('--output:csv', 'Output extracted pay data in CSV format (default if no output mode specified)', false)
        .option('--output:json', 'Output extracted pay data in JSON format', false)
        .option('--output:excel', 'Output extracted pay data in Excel (.xlsx) format', false)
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
        payDataRegexParsingRules: rawOpts['payData:regexParsingRules'] ?? rawOpts.payDataRegexParsingRules ?? 'src/regex.rules.json',
        outputFile: rawOpts['output:file'] ?? rawOpts.outputFile,
        outputRawText: rawOpts['output:raw_text'] ?? rawOpts.outputRawText ?? false,
        outputUnprocessedText: rawOpts['output:unprocessed_text'] ?? rawOpts.outputUnprocessedText ?? false,
        outputUnformatted: rawOpts['output:unformatted'] ?? rawOpts.outputUnformatted ?? false,
        outputConsole: rawOpts['output:console'] ?? rawOpts.outputConsole ?? false,
        outputCsv: rawOpts['output:csv'] ?? rawOpts.outputCsv ?? false,
        outputJson: rawOpts['output:json'] ?? rawOpts.outputJson ?? false,
        outputExcel: rawOpts['output:excel'] ?? rawOpts.outputExcel ?? false,
        outputRawPdf: rawOpts['output:raw_pdf'] ?? rawOpts.outputRawPdf ?? false,
        outputRawPdfOmitBinary: rawOpts['output:raw_pdf_omit_binary'] ?? rawOpts.outputRawPdfOmitBinary ?? false,
        inputRawPdfFile: rawOpts['input:raw_pdf'] ?? rawOpts.inputRawPdf ?? undefined,
    } as CliArgs;

    // If user requests omit-binary for raw PDF, imply raw PDF output mode
    if (options.outputRawPdfOmitBinary && !options.outputRawPdf) {
        options.outputRawPdf = true;
    }

    // If no specific output mode is specified, default to CSV format
    const hasOutputMode = options.outputRawPdf || options.outputRawText ||
        options.outputUnprocessedText || options.outputUnformatted ||
        options.outputCsv || options.outputJson || options.outputExcel;
    if (!hasOutputMode) {
        options.outputCsv = true;
    } return options;
}

/**
 * Determine which files to process based on CLI arguments
 */
async function getFilesToProcess(options: CliArgs): Promise<string[]> {
    // If --file is specified, resolve it intelligently
    if (options.file && options.file.length > 0) {
        const resolvedFiles: string[] = [];
        for (const file of options.file) {
            let filePath = file;
            if (!isAbsolute(filePath)) {
                // If a directory is provided, resolve relative to it; otherwise use as given (relative to CWD)
                filePath = options.directory ? join(options.directory, filePath) : filePath;
            }
            const fileStats = await stat(filePath).catch(() => null);
            if (!fileStats || !fileStats.isFile()) {
                throw new Error(`Specified file not found or not a file: ${filePath}`);
            }
            resolvedFiles.push(filePath);
        }
        return resolvedFiles;
    }

    // If no directory is provided, we cannot do batch processing
    if (!options.directory) {
        throw new Error('Batch processing requires --directory when --file is not provided');
    }

    // Read all files in directory
    const dir = options.directory!;
    const allFiles = await readdir(dir);
    let pdfFiles = allFiles
        .filter(file => file.toLowerCase().endsWith('.pdf'))
        .map(file => join(dir, file));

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

function resolveOutputPath(targetName: string, directory?: string): string {
    // If targetName appears to be just a filename (no path separators) join with directory
    if (directory && !/[\/\\]/.test(targetName) && !isAbsolute(targetName)) {
        return join(directory, targetName);
    }
    return targetName;
}

// Build a simple text output from pagesDetailed structure in a raw PDF JSON
function buildTextFromPagesDetailed(pagesDetailed: Array<any>): string {
    const horizontalLineMarker = '[═══ HORIZONTAL LINE ═══]';
    const lines: string[] = [];
    for (const page of pagesDetailed) {
        const items = Array.isArray(page.textItems) ? page.textItems : [];
        // Group items by Y (descending), then by X ascending
        const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
        const rows: { y: number; parts: string[] }[] = [];
        const yTol = 3;
        for (const it of sorted) {
            const last = rows[rows.length - 1];
            if (last && Math.abs(last.y - it.y) <= yTol) {
                last.parts.push(it.str ?? '');
            } else {
                rows.push({ y: it.y, parts: [it.str ?? ''] });
            }
        }
        const pageText = rows.map(r => r.parts.join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
        // Insert horizontal rule markers based on provided rules
        const rules = Array.isArray(page.horizontalRules) ? page.horizontalRules : [];
        const ruleYs = rules.map((r: any) => r.y).sort((a: number, b: number) => b - a);
        // Merge rules with text lines by approximate Y order: for simplicity, append markers near matching rows
        for (let i = 0; i < pageText.length; i++) {
            const rowY = rows[i]?.y;
            if (rowY === undefined) continue;
            // If a rule exists within tolerance near this rowY, insert a marker line above it
            const idx = ruleYs.findIndex((y: number) => Math.abs(y - rowY) <= yTol);
            if (idx !== -1) {
                lines.push(horizontalLineMarker);
                ruleYs.splice(idx, 1);
            }
            lines.push(pageText[i]);
        }
        // Append any remaining rules at the end of the page (rare)
        for (const _ of ruleYs) {
            lines.push(horizontalLineMarker);
        }
        lines.push(`\n-- ${page.number} of ${pagesDetailed.length} --\n`);
    }
    return lines.join('\n');
}

// Execute if run directly
if (require.main === module) {
    main().catch(error => {
        console.error('Fatal error:', error);
        process.exit(1);
    });
}
