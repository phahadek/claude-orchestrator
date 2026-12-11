type ProjectServiceModule = Pick<
  typeof import('./ProjectService'),
  'ProjectService' | 'getProjectRepos'
>;

let registered: ProjectServiceModule | undefined;

// config can't import ProjectService statically (circular), and a bare
// require() of the extensionless .ts path is not resolvable under vitest, so
// ProjectService registers itself here on load.
export function registerProjectService(mod: ProjectServiceModule): void {
  registered = mod;
}

export function getRegisteredProjectService():
  | ProjectServiceModule
  | undefined {
  return registered;
}
