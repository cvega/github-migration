export async function ownedArchive(organization: string, repository: string) {
  return Bun.gzipSync(
    await new Bun.Archive({
      "organizations_000001.json": JSON.stringify([{ url: organization }]),
      "repositories_000001.json": JSON.stringify([
        { private: true, owner: organization, url: repository, name: "project" },
      ]),
    }).bytes(),
  );
}
export const privateArchive = await ownedArchive(
  "https://gitlab.example/group",
  "https://gitlab.example/group/project",
);

export const importedRepository = {
  stdout:
    "model_name,source_url,target_url,state\nrepository,https://gitlab.example/group/project,https://ghes.example/target/project,renamed\n",
  stderr: "",
};
