# Paystub Parser - Requirements

## Overview
A command-line tool to parse PDF paystubs and extract structured data for personal finance tracking and tax preparation.

## Goals
- Extract key financial information from paystub PDFs
- Support multiple paystub formats from different employers
- Provide structured, machine-readable output
- Enable batch processing of multiple paystubs

## User Stories

### As a user, I want to:
1. Parse a single paystub PDF and get structured output
2. Batch process multiple paystub files at once and get structured output
3. Export data for spreadsheet analysis
4. Validate that all required fields were extracted
5. Handle different paystub layouts/formats

## Functional Requirements

### Input
- Accept PDF file path(s) as command-line arguments
- Support glob patterns for batch processing (e.g., `./paystubs/*.pdf`)
- Validate that input files exist and are valid PDFs

### Output
- JSON format with structured paystub data
- Optional CSV export for multiple paystubs
- Clear error messages for parsing failures
- Summary statistics for batch processing

### Data to Extract
- Employee information (name, ID, department)
- Pay period (start date, end date, pay date)
- Earnings (gross pay, overtime, bonuses)
- Deductions (federal tax, state tax, 401k, insurance)
- Net pay (take-home amount)
- Year-to-date totals

## Non-Functional Requirements

### Performance
- Parse a single paystub in under 2 seconds
- Handle batch processing of 100+ paystubs efficiently

### Reliability
- Gracefully handle malformed PDFs
- Provide partial results when some fields are missing
- Log warnings for ambiguous data

### Usability
- Clear command-line interface
- Helpful error messages
- Progress indicators for batch processing

## Out of Scope (v1.0)
- OCR for scanned/image-based PDFs
- Web interface or API
- Cloud storage integration
- Automatic categorization of deductions

## Success Criteria
- Successfully parses paystubs from at least 3 different employers
- Extracts all required fields with >95% accuracy
- Handles edge cases without crashing
- Complete documentation and examples
