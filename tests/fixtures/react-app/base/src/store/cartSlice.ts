import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

interface CartState {
  items: string[];
}

const initialState: CartState = { items: [] };

const cartSlice = createSlice({
  name: 'cart',
  initialState,
  reducers: {
    addItem(state, action: PayloadAction<string>) {
      state.items.push(action.payload);
    },
  },
});

export const { addItem } = cartSlice.actions;
export const cartReducer = cartSlice.reducer;
