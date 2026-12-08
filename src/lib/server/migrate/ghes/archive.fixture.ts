export const privateArchive = Bun.gzipSync(
  await new Bun.Archive({
    "repositories_000001.json": JSON.stringify([{ private: true }]),
  }).bytes(),
);
