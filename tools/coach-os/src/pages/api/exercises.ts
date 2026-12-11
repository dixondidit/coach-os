import { retiredExerciseMutation } from '../../lib/retiredExerciseMutation';

export const prerender = false;

const retired = retiredExerciseMutation();

export const POST = retired;
export const PUT = retired;
export const DELETE = retired;
