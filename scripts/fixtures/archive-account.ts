// Only the fixture server's Octokit lookup crosses this boundary.
globalThis.fetch = new Proxy(globalThis.fetch, {
  apply(fetch, receiver, args) {
    const url = String(args[0]?.url ?? args[0]);
    if (url.toLowerCase() === "https://ghes.example/api/v3/users/archive-existing")
      return Promise.resolve(
        Response.json({ type: "User", login: "Archive-Existing", suspended_at: null }),
      );
    if (url === "https://ghes.example/api/v3/users/archive-absent")
      return Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 }));
    return Reflect.apply(fetch, receiver, args);
  },
});
