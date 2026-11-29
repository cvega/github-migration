The synthetic Cloud responses in `page.server.test.ts` assume:

- Organization mannequin results use a GraphQL connection. An empty page contains no nodes and has no next cursor. [GitHub GraphQL pagination](https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api)
- A visible organization membership can have state `active`. [GitHub organization membership API](https://docs.github.com/en/rest/orgs/members#get-organization-membership-for-a-user)

The organization names, users and node IDs are local examples. These fixtures exercise dashboard response handling offline.
