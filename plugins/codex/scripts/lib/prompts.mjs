export function interpolateTemplate(template, variables) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => {
    return Object.hasOwn(variables, key) ? variables[key] : "";
  });
}
