import { json } from "@sveltejs/kit";
import {
  readProfileReport,
  submitProfileSelection,
} from "$lib/server/application/profiles/reports";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ params, url, locals }) => {
  const { data, init } = readProfileReport(params.id, url, locals);
  return json(data, init);
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
  const { data, init } = await submitProfileSelection(params.id, request, locals);
  return json(data, init);
};
