import api from '../lib/axios';
import { SignupPayload, LoginPayload } from '../types/auth';

export const signup = async (data: SignupPayload) => {
  return api.post("/auth/signup", data);
};

export const sendSignupOtp = async (data: SignupPayload) => {
  return api.post("/auth/send-otp", data);
};

export const resendSignupOtp = async (email: string) => {
  return api.post("/auth/resend-otp", { email });
};

export const verifySignupOtp = async (email: string, otp: string) => {
  return api.post("/auth/verify-otp", { email, otp });
};

export const login = async (data: LoginPayload) => {
  return api.post("/auth/login", data);
};

export const getMe = async () => {
  const response = await api.get("/auth/me");
console.log(response.data, 'response.data')
  return response.data;
};

export const logout = async () => {
  const response = await api.post('/auth/logout');
  return response.data;
}

// Cookie-only: the httpOnly refresh cookie is sent automatically (withCredentials).
export const refreshToken = async () => {
  const response = await api.post("/auth/refresh", {});
  return response.data;
}

export const updateProfile = async (name: string) => {
  const response = await api.patch("/auth/me", { name });
  return response.data;
};

export const changePassword = async (currentPassword: string, newPassword: string) => {
  const response = await api.patch("/auth/me/password", { currentPassword, newPassword });
  return response.data;
};

