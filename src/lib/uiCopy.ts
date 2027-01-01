export const UI_COPY = {
  syncSummary: {
    label: 'Sync summary sheet',
    busyLabel: 'Syncing summary…',
    tooltip: 'Update the summary sheet in Google Sheets',
    successToast: 'Summary sheet updated in Google Sheets.',
  },
  employee: {
    placeholder: 'e.g. Jane Smith',
    duplicateNameError:
      'An employee with a similar name already exists. Please enter a different name.',
  },
} as const;
