/**
 * Notes appended to flow parameter descriptions.
 *
 * Step templates can only hold placeholders as strings ("{{threshold}}"), but
 * the tools validate types: a number substituted as "2" is rejected.
 */
export const NUMBER_PARAM = ' — a number: substitute it without quotes (2, not "2")';

export const OBJECT_PARAM = ' — a JSON object: substitute the object itself, not a string';

export const OPTIONAL_PARAM = ' — optional: when it is not given, remove the field from the step input instead of leaving the {{placeholder}}';
