"""add magic_link_requests

Passwordless sign-in from the plan page's account gate. Holds the
anonymous preview plan until the emailed link is opened (see
models/user.py::MagicLinkRequest).

Revision ID: 5e7d2c4b8a1f
Revises: a8d3f61b92ce
Create Date: 2026-12-08 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '5e7d2c4b8a1f'
down_revision: Union[str, None] = 'a8d3f61b92ce'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'magic_link_requests',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('email', sa.String(length=255), nullable=False),
        sa.Column('token_hash', sa.String(length=64), nullable=False),
        sa.Column('pending_build', sa.JSON(), nullable=True),
        sa.Column('expires_at', sa.DateTime(), nullable=False),
        sa.Column('used_at', sa.DateTime(), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=True),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index(op.f('ix_magic_link_requests_id'), 'magic_link_requests', ['id'], unique=False)
    op.create_index(op.f('ix_magic_link_requests_email'), 'magic_link_requests', ['email'], unique=False)
    op.create_index(op.f('ix_magic_link_requests_token_hash'), 'magic_link_requests', ['token_hash'], unique=True)


def downgrade() -> None:
    op.drop_index(op.f('ix_magic_link_requests_token_hash'), table_name='magic_link_requests')
    op.drop_index(op.f('ix_magic_link_requests_email'), table_name='magic_link_requests')
    op.drop_index(op.f('ix_magic_link_requests_id'), table_name='magic_link_requests')
    op.drop_table('magic_link_requests')
