import robotsParserModule from 'robots-parser';

// The package is CommonJS, but its types declare a default export.
export const robotsParser = robotsParserModule as unknown as typeof robotsParserModule.default;
