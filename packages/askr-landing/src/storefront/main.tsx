import './storefront.css';
import { checkBrowserStore, createBrowserClient, defineAskrElement } from '@elisym/askr-widget';
import { mount } from '../mount';
import { StorefrontApp } from './StorefrontApp';

defineAskrElement(window, createBrowserClient, checkBrowserStore);
mount(<StorefrontApp />);
